package io.github.likeelysia.formalagent.memory;

import com.fasterxml.jackson.core.type.TypeReference;
import io.github.likeelysia.formalagent.agent.PythonWorker;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.config.AppConfig;
import io.github.likeelysia.formalagent.conversation.ChatMessage;
import io.github.likeelysia.formalagent.llm.LlmClient;
import io.github.likeelysia.formalagent.prompt.Prompts;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * 用大模型提炼长期记忆(默认实现)。
 *
 * <p><b>两道闸</b>:
 * <pre>
 *   ①规则预筛({@link MemoryFilter})   →  明显的寒暄/确认直接扔,连模型都不调
 *   ②模型打分(keep >= 阈值)           →  留下"值得长期记住"的
 * </pre>
 *
 * <p>提示词外置在 {@code resources/prompts/memory-extract.txt}(什么叫"值得记"是要反复调的文案)。
 *
 * <p><b>解析容错</b>:模型不一定乖乖给标准 JSON —— 见过裸数组、带 ```json 围栏、
 * {@code {"memories":[...]}} 套壳、数组塞进字符串里。这里逐层剥,兼容带编号的分行列表，损坏的 JSON 保留水位重试。
 */
@Component
public class LlmMemoryExtractor implements MemoryExtractor {

    private static final Logger log = LoggerFactory.getLogger(LlmMemoryExtractor.class);

    private static final int DEFAULT_MAX_ITEMS = 5;
    private static final double DEFAULT_KEEP_SCORE = 0.5;

    private final LlmClient llm;
    private final ObjectMapper mapper;
    private final double keepScore;
    private final int maxItems;
    private final int minChars;

    @Autowired
    public LlmMemoryExtractor(LlmClient llm, ObjectMapper mapper, AppConfig config) {
        this(llm, mapper, longTermOf(config));
    }

    /** 测试 / 手工装配用:直接给这一段配置。 */
    public LlmMemoryExtractor(LlmClient llm, ObjectMapper mapper, AppConfig.Memory.LongTerm config) {
        this.llm = llm;
        this.mapper = mapper;
        this.keepScore = config == null ? DEFAULT_KEEP_SCORE : config.keepScore();
        this.maxItems = (config == null || config.maxItems() <= 0) ? DEFAULT_MAX_ITEMS : config.maxItems();
        this.minChars = (config == null || config.minChars() <= 0)
                ? MemoryFilter.DEFAULT_MIN_CHARS
                : config.minChars();
    }

    @Override
    public Result extract(List<ChatMessage> turns) {
        List<ChatMessage> kept = MemoryFilter.prescreen(turns == null ? List.of() : turns, minChars);
        if (kept.isEmpty()) {
            return Result.empty();                  // 全是寒暄:省一次模型调用,算"成功但没有"
        }

        try {
            var items = PythonWorker.memory("extract", Map.of(
                    "turns", LlmSessionSummarizer.dialogue(kept),
                    "threshold", keepScore, "maxItems", maxItems),
                    Prompts.get("memory-extract"), llm);
            if (!items.isArray() || items.size() > maxItems) return Result.failed();
            return Result.ok(mapper.convertValue(items, new TypeReference<List<MemoryCandidate>>() {}));
        } catch (RuntimeException e) {
            log.warn("记忆提炼暂时失败，保留处理进度等待重试");
            return Result.failed();
        }
    }

    private static AppConfig.Memory.LongTerm longTermOf(AppConfig config) {
        return config == null || config.memory() == null ? null : config.memory().longTerm();
    }
}
