package io.github.likeelysia.formalagent.agent;

import static org.junit.jupiter.api.Assertions.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.agent.tool.ReadVocabNotebookTool;
import io.github.likeelysia.formalagent.chat.Message;
import io.github.likeelysia.formalagent.exception.AgentException;
import io.github.likeelysia.formalagent.llm.ChatOptions;
import io.github.likeelysia.formalagent.llm.LlmClient;
import io.github.likeelysia.formalagent.llm.dto.*;
import io.github.likeelysia.formalagent.vocab.VocabNotebook;
import io.github.likeelysia.formalagent.vocab.VocabService;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PythonIntegrationTest {
    private final ObjectMapper mapper = new ObjectMapper();

    private static AssistantTurn request(String name) {
        return new AssistantTurn(null, List.of(new ToolCall("id", "function",
                new ToolCall.Function(name, "{\"query\":\"\"}"))));
    }

    @Test void failedLookupCannotAuthorizeWebOrInventAnswer() {
        var broken = new AgentServiceTest.FakeTool() {
            @Override public String name() { return "search_knowledge"; }
            @Override public String execute(Map<String, Object> args) { throw new IllegalStateException("sensitive"); }
        };
        var web = new AgentServiceTest.FakeTool() {
            @Override public String name() { return "search_web"; }
        };
        var llm = new AgentServiceTest.ScriptedLlm(request("search_knowledge"),
                request("search_web"), new AssistantTurn("hallucination", null));
        var reply = new AgentService(llm, List.of(broken, web), mapper).run("test", List.of(), true);
        assertEquals(0, web.calls);
        assertTrue(reply.answer().contains("检索失败"));
        assertFalse(llm.lastMessages.toString().contains("sensitive"));
        assertEquals(3, llm.turns);
    }

    @Test void cancelAfterPartialOutputCannotRunToolOrReplay() {
        var tool = new AgentServiceTest.FakeTool();
        var llm = new AgentServiceTest.ScriptedLlm(new AssistantTurn("partial", request("fake_tool").toolCalls()));
        var agent = new AgentService(llm, List.of(tool), mapper);
        var cancelled = new StreamSink() {
            boolean stop;
            public void onDelta(String text) { stop = true; }
            public void onReset() {}
            public boolean isCancelled() { return stop; }
        };
        assertThrows(AgentException.class, () -> agent.runStream("test", List.of(), cancelled));
        assertEquals(0, tool.calls);
        assertEquals(1, llm.turns);
    }

    @Test void parallelNotebooksAreIsolated(@TempDir Path temp) throws Exception {
        LlmClient model = new LlmClient() {
            public String chat(List<Message> m, ChatOptions o) { throw new AssertionError(); }
            public AssistantTurn chatWithTools(List<AgentMessage> m, List<ToolDefinition> tools) {
                var last = m.get(m.size() - 1);
                return last.role().equals("tool") ? new AssistantTurn(last.content(), null)
                        : request("read_vocab_notebook");
            }
        };
        var base = new AgentService(model, List.of(), mapper);
        var pool = Executors.newFixedThreadPool(2);
        try {
            List<Future<AgentResult>> replies = new ArrayList<>();
            for (String word : List.of("apricot", "blueberry")) {
                var book = new VocabNotebook(mapper, temp.resolve(word + ".json").toString());
                book.save(List.of(new VocabService.Word(word, "", "水果", "", "", "",
                        List.of(word), 1, List.of(), "", word, "FOUND", null)));
                var agent = base.withAdditionalTool(new ReadVocabNotebookTool(book, mapper));
                replies.add(pool.submit(() -> agent.run("查词")));
            }
            var a = replies.get(0).get(20, TimeUnit.SECONDS);
            var b = replies.get(1).get(20, TimeUnit.SECONDS);
            assertTrue(a.answer().contains("apricot") && !a.answer().contains("blueberry"));
            assertTrue(b.answer().contains("blueberry") && !b.answer().contains("apricot"));
            assertEquals(List.of("read_vocab_notebook"), a.trace());
        } finally {
            pool.shutdownNow();
        }
    }
}
