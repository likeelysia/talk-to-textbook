package io.github.likeelysia.formalagent.agent;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.agent.tool.WebSearchTool;
import io.github.likeelysia.formalagent.exception.AgentException;
import io.github.likeelysia.formalagent.llm.LlmClient;
import io.github.likeelysia.formalagent.llm.dto.AgentMessage;
import io.github.likeelysia.formalagent.llm.dto.AssistantTurn;
import io.github.likeelysia.formalagent.llm.dto.ToolDefinition;
import io.github.likeelysia.formalagent.prompt.Prompts;
import jakarta.annotation.PostConstruct;
import java.util.*;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** Python 编排 ReAct。Java 只执行本账号、本请求获准的模型和工具调用。 */
@Component
public class AgentService {
    @Value("${fa.context.tool-result-max-chars:6000}")
    private int toolResultMaxChars = 6000;
    private final LlmClient llm;
    private final ObjectMapper mapper;
    private final Map<String, Tool> tools = new LinkedHashMap<>();

    public AgentService(LlmClient llm, List<Tool> tools, ObjectMapper mapper) {
        this.llm = llm;
        this.mapper = mapper;
        for (Tool tool : tools) {
            if (tool instanceof WebSearchTool web && !web.configured()) continue;
            this.tools.put(tool.name(), tool);
        }
    }

    @PostConstruct
    void verifyEngine() {
        PythonWorker.verify();
        LoggerFactory.getLogger(AgentService.class).info("Python Agent ready (protocol 1)");
    }

    public AgentService withAdditionalTool(Tool tool) {
        if (tools.containsKey(tool.name())) throw new IllegalArgumentException("工具名称重复");
        List<Tool> scopedTools = new ArrayList<>(tools.values());
        scopedTools.add(tool);
        AgentService scoped = new AgentService(llm, scopedTools, mapper);
        scoped.toolResultMaxChars = toolResultMaxChars;
        return scoped;
    }

    public AgentResult run(String question) {
        return run(question, List.of());
    }

    public AgentResult run(String question, List<AgentMessage> history) {
        return run(question, history, false);
    }

    public AgentResult run(String question, List<AgentMessage> history, boolean webSearch) {
        return runStream(question, history, null, webSearch);
    }

    public AgentResult runStream(String question, List<AgentMessage> history, StreamSink sink) {
        return runStream(question, history, sink, false);
    }

    public AgentResult runStream(String question, List<AgentMessage> history, StreamSink sink, boolean webSearch) {
        return ask(question, new Context(null, null, history, null), sink, webSearch);
    }

    public record Context(AgentMessage core, AgentMessage recall, List<AgentMessage> history, Integer budget) {
        public Context {
            history = history == null ? List.of() : history;
        }
    }

    public AgentResult ask(String question, Context context, StreamSink sink, boolean webSearch) {
        if (question == null || question.isBlank()) throw new AgentException("问题不能为空");
        Gateway gateway = new Gateway(sink, webSearch);
        gateway.checkCancelled();
        JsonNode result = PythonWorker.run("answer", Map.of(
                "question", question, "context", context, "web", webSearch,
                "system", Prompts.get("agent-system"), "tools", tools.keySet(),
                "limit", toolResultMaxChars), gateway::handle);
        gateway.checkCancelled();
        AgentResult answer = mapper.convertValue(result, AgentResult.class);
        if (answer.steps() != gateway.steps || answer.answer() == null || answer.trace() == null) {
            throw PythonWorker.invalid();
        }
        return answer;
    }

    /** 请求级权限和调用预算，不在用户间共享。模型流直接推给网页，无需逐字跨进程传输。 */
    private final class Gateway {
        private final StreamSink sink;
        private final boolean allowWeb;
        private final List<ToolDefinition> definitions;
        private int steps, toolCount;
        private boolean webUsed;
        private int knowledgeStep;

        Gateway(StreamSink sink, boolean web) {
            this.sink = sink;
            this.allowWeb = web && tools.containsKey("search_web") && tools.containsKey("search_knowledge");
            definitions = tools.values().stream().filter(t -> allowWeb || !"search_web".equals(t.name()))
                    .map(Tool::definition).toList();
        }

        void checkCancelled() {
            if (Thread.currentThread().isInterrupted() || (sink != null && sink.isCancelled())) {
                throw new AgentException("客户端已取消本次生成");
            }
        }

        Object handle(JsonNode event) {
            checkCancelled();
            return switch (event.path("op").asText()) {
                case "model" -> {
                    if (++steps > 6) throw PythonWorker.invalid();
                    toolCount = 0;
                    List<AgentMessage> messages = mapper.convertValue(event.get("messages"), new TypeReference<>() {});
                    AssistantTurn turn = sink == null ? llm.chatWithTools(messages, definitions)
                            : llm.chatWithToolsStream(messages, definitions, sink::onDelta, sink::isCancelled);
                    checkCancelled();
                    yield Map.of("content", Objects.requireNonNullElse(turn.content(), ""),
                            "calls", turn.toolCalls() == null ? List.of() : turn.toolCalls());
                }
                case "reset" -> {
                    if (sink != null) sink.onReset();
                    yield Map.of();
                }
                case "tool" -> execute(event.path("name").asText(), event.path("arguments").asText());
                default -> throw PythonWorker.invalid();
            };
        }

        Object execute(String name, String raw) {
            Tool tool = tools.get(name);
            boolean web = "search_web".equals(name);
            if (steps == 0 || ++toolCount > 12 || tool == null ||
                    (web && (!allowWeb || webUsed || knowledgeStep == 0 || knowledgeStep >= steps))) {
                throw PythonWorker.invalid();
            }
            if (web) webUsed = true;
            if (sink != null) sink.onStatus(web ? "正在联网补查…" : "正在查资料(" + name + ")…");
            checkCancelled();
            try {
                Map<String, Object> args = raw.isBlank() ? Map.of()
                        : mapper.readerFor(new TypeReference<Map<String, Object>>() {})
                                .with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                                .readValue(raw);
                if (args == null) throw new IllegalArgumentException();
                String value = tool.execute(args);
                if (value == null) throw new IllegalStateException();
                // The worker truncates model context. Also bound the transport before serializing a large page.
                if (toolResultMaxChars > 0 && value.length() > toolResultMaxChars + 2L) {
                    int end = toolResultMaxChars + 2;
                    if (Character.isHighSurrogate(value.charAt(end - 1))) end--;
                    value = value.substring(0, end);
                }
                if ("search_knowledge".equals(name) && knowledgeStep == 0) knowledgeStep = steps;
                return Map.of("ok", true, "text", value);
            } catch (Exception ex) {
                return Map.of("ok", false, "text", "工具执行失败，请核对参数或稍后重试。");
            }
        }
    }
}
