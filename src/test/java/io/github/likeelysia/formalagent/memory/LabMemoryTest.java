package io.github.likeelysia.formalagent.memory;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.account.UserCommitLock;
import io.github.likeelysia.formalagent.config.AppConfig;
import io.github.likeelysia.formalagent.conversation.ConversationService;
import io.github.likeelysia.formalagent.conversation.ConversationStore;
import io.github.likeelysia.formalagent.web.MemoryController;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** 清空共享记忆的回归测试。 */
class LabMemoryTest {
    @TempDir Path tmp;
    final ObjectMapper mapper = new ObjectMapper();
    ConversationService conversations;
    LongTermMemory memory;
    MemoryController api;
    final MemoryExtractor extractor = turns -> MemoryExtractor.Result.empty();

    @BeforeEach void prepare() {
        UserCommitLock lock = new UserCommitLock();
        conversations = new ConversationService(new ConversationStore(mapper, tmp.resolve("convs")), lock);
        conversations.init();
        MemoryStore store = new MemoryStore(mapper, tmp.resolve("mem"), "test");
        AppConfig.Memory.LongTerm settings = new AppConfig.Memory.LongTerm(
                true, tmp.resolve("mem").toString(), 6, 0.5, 5, 0.9, 5, 0, 500);
        memory = new LongTermMemory(store, extractor, text -> new float[] {1, 0},
                conversations, settings, Runnable::run, (c, n) -> Map.of(), null);
        memory.setCommitLock(lock);
        api = new MemoryController(memory, null);
    }

    @Test void clearRequiresExactGroupEvenFromRootAndWhenIndexIsStale() throws Exception {
        String a = conversations.create("A").id();
        String b = conversations.create("B").id();
        String c = conversations.create("C").id();
        String other = conversations.create("other").id();
        var index = tmp.resolve("convs/index.json");
        var stale = java.nio.file.Files.readString(index);
        conversations.shareMemory(a, b);
        memory.remember(a, "shared");
        memory.remember(other, "separate");
        java.nio.file.Files.writeString(index, stale);
        var group = api.group(null, b);
        assertThat(group.members()).extracting(ConversationService.Member::title).containsExactlyInAnyOrder("A", "B");
        assertThatThrownBy(() -> api.forgetAll(b)).hasMessageContaining("未确认");
        assertThatThrownBy(() -> api.forgetAll(a)).hasMessageContaining("未确认");
        assertThatThrownBy(() -> api.forgetAll(null, a, group.confirmation())).hasMessageContaining("未确认");
        conversations.shareMemory(c, b);
        assertThatThrownBy(() -> api.forgetAll(null, b, group.confirmation())).hasMessageContaining("已变化");
        assertThat(memory.list(a)).hasSize(1);
        api.forgetAll(null, b, api.group(null, b).confirmation());
        assertThat(memory.list(a)).isEmpty();
        assertThat(memory.list(b)).isEmpty();
        assertThat(memory.list(other)).hasSize(1);
    }

    @Test void chainsAndDeletedRootsStillNeedConfirmation() {
        String a = conversations.create("A").id();
        String b = conversations.create("B").id();
        String c = conversations.create("C").id();
        conversations.shareMemory(a, b);
        conversations.shareMemory(b, c);
        assertThat(api.group(null, a).members()).hasSize(3);
        conversations.delete(c);
        assertThat(api.group(null, b).members()).hasSize(2);
        assertThatThrownBy(() -> api.forgetAll(a)).hasMessageContaining("未确认");
        conversations.shareMemory(a, null);
        api.forgetAll(a);
        assertThatThrownBy(() -> api.forgetAll(b)).hasMessageContaining("未确认");
    }
}
