package io.github.likeelysia.formalagent.conversation;

import static org.junit.jupiter.api.Assertions.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.exception.AgentException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class ReviewConversationTest {
    @TempDir Path tmp;

    @ParameterizedTest
    @ValueSource(strings = {"", "{\"messages\":[", "null", "{\"id\":\"wrong\"}", "{\"id\":\"default\"}{}"})
    void damagedDefaultSurvivesStartupAndWrites(String bad) throws Exception {
        var service = new ConversationService(new ConversationStore(new ObjectMapper(), tmp));
        service.init();
        var other = service.create("其他对话");
        var file = tmp.resolve("default.json");
        Files.writeString(file, bad);
        service.init();
        assertTrue(service.list().contains(other));
        assertThrows(AgentException.class, () -> service.get(null));
        assertThrows(AgentException.class, () -> service.record("default", "q", "a", null));
        assertEquals(bad, Files.readString(file));
        service.record(other.id(), "q", "a", null);
        assertEquals(2, service.get(other.id()).messages().size());
        assertEquals(bad, Files.readString(file));
    }

    @org.junit.jupiter.api.Test void interruptedWritePreservesOriginalAndBackup() throws Exception {
        var service = new ConversationService(new ConversationStore(new ObjectMapper(), tmp));
        String id = service.create("原对话").id();
        Path file = tmp.resolve(id + ".json");
        Path backup = tmp.resolve(id + ".json.bak");
        byte[] original = Files.readAllBytes(file);
        service.record(id, "q", "a", null);
        assertArrayEquals(original, Files.readAllBytes(backup));
        byte[] latest = Files.readAllBytes(file);
        // 让临时文件落盘失败。真实目标和上一版都必须保持不变。
        var broken = new ObjectMapper().registerModule(new com.fasterxml.jackson.databind.module.SimpleModule()
                .addSerializer(Conversation.class, new com.fasterxml.jackson.databind.JsonSerializer<Conversation>() {
                    @Override public void serialize(Conversation value, com.fasterxml.jackson.core.JsonGenerator out,
                            com.fasterxml.jackson.databind.SerializerProvider provider) throws java.io.IOException {
                        out.writeStartObject();
                        throw new java.io.IOException("test interrupted write");
                    }
                }));
        var badStore = new ConversationStore(broken, tmp);
        assertThrows(AgentException.class, () -> badStore.update(id, c -> c.renamed("不应写入")));
        assertArrayEquals(latest, Files.readAllBytes(file));
        assertArrayEquals(original, Files.readAllBytes(backup));
        assertEquals(2, new ConversationStore(new ObjectMapper(), tmp).load(id).orElseThrow().messages().size());
        try (var files = Files.list(tmp)) {
            assertFalse(files.anyMatch(f -> f.toString().endsWith(".tmp")));
        }
        service.delete(id);
        assertFalse(Files.exists(backup));
    }
}
