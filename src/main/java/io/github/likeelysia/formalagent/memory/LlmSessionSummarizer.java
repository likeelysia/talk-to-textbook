package io.github.likeelysia.formalagent.memory;

import io.github.likeelysia.formalagent.agent.PythonWorker;
import io.github.likeelysia.formalagent.conversation.ChatMessage;
import io.github.likeelysia.formalagent.llm.LlmClient;
import io.github.likeelysia.formalagent.prompt.Prompts;
import java.util.Map;
import java.util.List;
import org.springframework.stereotype.Component;

/**
 * 用大模型做摘要(默认实现)。
 *
 * <p>提示词同样外置在 {@code resources/prompts/session-summarize.txt} —— 摘要要留什么、
 * 扔什么,是要反复调的文案,不该焊在 Java 里。
 *
 * <p>注意:这里走的是 {@link LlmClient#chat} 这条<b>普通对话</b>通道(不带工具),
 * 和 Agent 那条链路互不干扰 —— 摘要本身不需要查知识库。
 */
@Component
public class LlmSessionSummarizer implements SessionSummarizer {

    private final LlmClient llm;

    public LlmSessionSummarizer(LlmClient llm) {
        this.llm = llm;
    }

    @Override
    public String summarize(String previousSummary, List<ChatMessage> evicted) {
        return PythonWorker.memory("summarize",
                Map.of("previous", previousSummary == null ? "" : previousSummary, "turns", dialogue(evicted)),
                Prompts.get("session-summarize"), llm).asText();
    }

    record Line(boolean user, String text) {}

    static List<Line> dialogue(List<ChatMessage> messages) {
        return messages.stream().map(m -> new Line(m.fromUser(), m.content() == null ? "" : m.content())).toList();
    }
}
