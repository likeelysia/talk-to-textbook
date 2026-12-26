package io.github.likeelysia.formalagent.agent;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.agent.tool.SearchKnowledgeTool;
import io.github.likeelysia.formalagent.knowledge.KnowledgeStore;
import io.github.likeelysia.formalagent.llm.dto.AssistantTurn;
import io.github.likeelysia.formalagent.llm.dto.ToolCall;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class KnowledgeGateTest {
    private final KnowledgeStore store = mock(KnowledgeStore.class);
    private final AgentServiceTest.FakeTool web = new AgentServiceTest.FakeTool() {
        @Override public String name() { return "search_web"; }
    };

    private AssistantTurn request(String name, String args) {
        return new AssistantTurn(null, List.of(new ToolCall(name, "function", new ToolCall.Function(name, args))));
    }

    private void run(String args) {
        var llm = new AgentServiceTest.ScriptedLlm(request("search_knowledge", args),
                request("search_web", "{}"), new AssistantTurn("answer", null));
        new AgentService(llm, List.of(new SearchKnowledgeTool(store), web), new ObjectMapper())
                .run("demo", List.of(), true);
    }

    @ParameterizedTest
    @ValueSource(strings = {"{", "{}", "{\"query\":\"x\"}{}", "{\"query\":\" \"}", "{\"query\":[]}", "{\"query\":\"x\",\"top_k\":0}",
            "{\"query\":\"x\",\"top_k\":-1}", "{\"query\":\"x\",\"top_k\":2.5}", "{\"query\":\"x\",\"top_k\":\"bad\"}"})
    void invalidArgumentsDoNotUnlockWeb(String args) {
        run(args);
        assertEquals(0, web.calls);
        verifyNoInteractions(store);
    }

    @Test void realSearchWithNoMatchesCanUnlockWeb() {
        run("{\"query\":\"x\"}");
        verify(store).search("x", 5);
        assertEquals(1, web.calls);
    }

    @Test void brokenStoreIsNotAValidEmptyResult() {
        when(store.search("x", 5)).thenReturn(null);
        run("{\"query\":\"x\"}");
        assertEquals(0, web.calls);
    }

    @Test void correctedLookupCanUnlockWebOnlyAfterSuccessfulRetry() {
        var llm = new AgentServiceTest.ScriptedLlm(request("search_knowledge", "{}"),
                request("search_knowledge", "{\"query\":\"x\",\"top_k\":3}"),
                request("search_web", "{}"), new AssistantTurn("answer", null));
        new AgentService(llm, List.of(new SearchKnowledgeTool(store), web), new ObjectMapper())
                .run("demo", List.of(), true);
        verify(store).search("x", 3);
        assertEquals(1, web.calls);
    }
}
