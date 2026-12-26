package io.github.likeelysia.formalagent.memory;

import static org.junit.jupiter.api.Assertions.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.config.AppConfig;
import io.github.likeelysia.formalagent.conversation.ChatMessage;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PythonMemoryTest {
    @Test void malformedJsonIsRetryable() {
        var extractor = new LlmMemoryExtractor((messages, options) -> "[{\"text\":\"partial",
                new ObjectMapper(), (AppConfig.Memory.LongTerm) null);
        var result = extractor.extract(List.of(ChatMessage.user("请记住我希望每周末学习物理和数学，重点练习电磁学"),
                ChatMessage.assistant("收到", null)));
        assertFalse(result.success());
        assertTrue(result.candidates().isEmpty());
    }

    @Test void reconciliationUsesOwnerProfile(@TempDir Path temp) {
        var original = new CoreMemoryStore(temp.resolve("default.md").toString(), 100);
        var scoped = new CoreMemoryStore(temp.resolve("user.md").toString(), 100);
        original.save("unrelated");
        scoped.save("scoped");
        var prompt = new AtomicReference<String>();
        var reconciler = new LlmMemoryReconciler((history, options) -> {
            prompt.set(history.get(1).getContent());
            return "[]";
        }, new ObjectMapper(), true, original);
        reconciler.forCore(scoped).decide(List.of(MemoryCandidate.of("hi")), List.of());
        assertTrue(prompt.get().contains("scoped"));
        assertFalse(prompt.get().contains("unrelated"));
    }
}
