package io.github.likeelysia.formalagent.agent;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.exception.AgentException;
import io.github.likeelysia.formalagent.exception.OverloadedException;
import io.github.likeelysia.formalagent.llm.LlmClient;
import io.github.likeelysia.formalagent.chat.Message;
import java.io.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.*;
import java.util.function.Function;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * One request per isolated Python interpreter. Only this class owns the pipes.
 * Callbacks run on the caller's thread to preserve cancellation, model limits and user scope.
 */
public final class PythonWorker {
    private PythonWorker() {}

    private static final int MAX_FRAME = 8 * 1024 * 1024;
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Semaphore SLOTS = new Semaphore(4, true);
    private static final ScheduledThreadPoolExecutor TIMER = timer();
    private static Path program;

    private static ScheduledThreadPoolExecutor timer() {
        ScheduledThreadPoolExecutor timer = new ScheduledThreadPoolExecutor(1, r -> {
            Thread t = new Thread(r, "agent-pipe-guard");
            t.setDaemon(true);
            return t;
        });
        timer.setRemoveOnCancelPolicy(true);
        return timer;
    }

    // Ship the reviewed scripts with the jar. Never load a script from a user upload or the working directory.
    private static synchronized Path program() throws IOException {
        if (program != null && Files.isRegularFile(program)) return program;
        Path archive = Files.createTempFile("lamplit-", ".pyz");
        archive.toFile().deleteOnExit();
        try (ZipOutputStream zip = new ZipOutputStream(Files.newOutputStream(archive))) {
            for (String name : List.of("__main__.py", "workflow.py", "memory.py")) {
                try (InputStream in = PythonWorker.class.getResourceAsStream("/python/" + name)) {
                    if (in == null) throw new IOException("Missing Python resource " + name);
                    zip.putNextEntry(new ZipEntry(name));
                    in.transferTo(zip);
                    zip.closeEntry();
                }
            }
        }
        program = archive;
        return archive;
    }

    private static Process start() throws IOException {
        String python = System.getenv("FA_AGENT_PYTHON");
        if (python == null || python.isBlank()) python = File.separatorChar == '\\' ? "python" : "python3";
        ProcessBuilder builder = new ProcessBuilder(python, "-I", "-S", "-B", "-X", "utf8",
                program().toString());
        Set<String> keep = Set.of("SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG");
        builder.environment().keySet().removeIf(k -> !keep.contains(k.toUpperCase(java.util.Locale.ROOT)));
        builder.redirectError(ProcessBuilder.Redirect.DISCARD);
        return builder.start();
    }

    public static void verify() {
        JsonNode status = run("health", Map.of(), event -> { throw invalid(); });
        if (status.path("protocol").asInt() != 1 || !status.path("ready").asBoolean()) {
            throw new AgentException("需要 Python 3.9+，请检查 FA_AGENT_PYTHON");
        }
    }

    public static AgentException invalid() {
        return new AgentException("Python Agent 返回格式异常，本次操作已中止");
    }

    public static JsonNode run(String action, Object data, Function<JsonNode, Object> handle) {
        try {
            if (!SLOTS.tryAcquire(5, TimeUnit.SECONDS)) throw new OverloadedException("Agent 忙，请稍后重试");
            try {
                Process process = start();
                try {
                    return exchange(process, Map.of("action", action, "data", data), handle);
                } finally {
                    if (process.isAlive()) process.destroyForcibly();
                    close(process.getOutputStream());
                    close(process.getInputStream());
                    close(process.getErrorStream());
                }
            } finally {
                SLOTS.release();
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new AgentException("Agent 已中止");
        } catch (IOException failure) {
            throw new AgentException("Python Agent 无法通信，请检查 Python 3.9+ 和 FA_AGENT_PYTHON", failure);
        }
    }

    private static void close(Closeable stream) {
        try { stream.close(); } catch (IOException ignored) { /* child has exited */ }
    }

    private static JsonNode exchange(Process process, Object payload, Function<JsonNode, Object> handle)
            throws IOException, InterruptedException {
        InputStream input = new BufferedInputStream(process.getInputStream());
        OutputStream output = process.getOutputStream();
        // Cap both the number and the size of frames. No application callback runs under the pipe timeout.
        for (int i = 0; i < 96; i++) {
            byte[] bytes = JSON.writeValueAsBytes(payload);
            if (bytes.length >= MAX_FRAME) throw new AgentException("Agent 输入过长，请缩短后重试");
            ScheduledFuture<?> deadline = TIMER.schedule(process::destroyForcibly, 12, TimeUnit.SECONDS);
            JsonNode event;
            try {
                output.write(bytes);
                output.write('\n');
                output.flush();
                ByteArrayOutputStream line = new ByteArrayOutputStream();
                for (int b; (b = input.read()) != '\n'; ) {
                    if (b == -1) throw new EOFException("Python worker exited");
                    if (line.size() >= MAX_FRAME) throw invalid();
                    line.write(b);
                }
                event = JSON.readTree(line.toByteArray());
            } finally {
                deadline.cancel(false);
            }
            String op = event.path("op").asText("");
            if ("error".equals(op)) throw invalid();
            if ("done".equals(op)) {
                if (!event.hasNonNull("result") || !process.waitFor(2, TimeUnit.SECONDS)
                        || process.exitValue() != 0) throw invalid();
                return event.get("result");
            }
            payload = handle.apply(event);
        }
        throw invalid();
    }

    /** Memory operations may ask for one ordinary model call. No tools or data directory are exposed. */
    public static JsonNode memory(String action, Object data, String system, LlmClient llm) {
        return run(action, data, new Function<>() {
            private boolean called;
            public Object apply(JsonNode event) {
                if (called || !"chat".equals(event.path("op").asText()) || !event.path("body").isTextual()) {
                    throw invalid();
                }
                called = true;
                String text = llm.chat(List.of(new Message("system", system),
                        new Message("user", event.get("body").asText())));
                if (text == null || text.isBlank()) throw invalid();
                return Map.of("text", text);
            }
        });
    }
}
