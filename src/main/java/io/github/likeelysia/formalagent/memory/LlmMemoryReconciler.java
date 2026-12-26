package io.github.likeelysia.formalagent.memory;

import com.fasterxml.jackson.core.type.TypeReference;
import io.github.likeelysia.formalagent.agent.PythonWorker;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.llm.LlmClient;
import io.github.likeelysia.formalagent.prompt.Prompts;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.ArrayList;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * 用大模型做记忆对账(默认实现)。
 *
 * <p>一次提炼只多调一次模型:把所有候选 + 每条候选的相似旧记忆打包成一个 Prompt,
 * 让模型返回"第几条、什么操作、动哪条"。返回不合法/调用失败时返回空表,
 * 由 {@link LongTermMemory} 退回"太像就合并、否则新增"的老逻辑 —— 宁可少改,不要写坏。
 */
@Component
public class LlmMemoryReconciler implements MemoryReconciler {

    private static final Logger log = LoggerFactory.getLogger(LlmMemoryReconciler.class);

    private final LlmClient llm;
    private final ObjectMapper mapper;
    private final boolean enabled;
    private final CoreMemoryStore coreMemory;

    @Autowired
    public LlmMemoryReconciler(LlmClient llm, ObjectMapper mapper,
                               @Value("${fa.memory.long-term.reconcile:true}") boolean enabled,
                               CoreMemoryStore coreMemory) {
        this.llm = llm;
        this.mapper = mapper;
        this.enabled = enabled;
        this.coreMemory = coreMemory;
    }

    /** 测试 / 手工装配用:不接核心档案。 */
    public LlmMemoryReconciler(LlmClient llm, ObjectMapper mapper, boolean enabled) {
        this(llm, mapper, enabled, null);
    }

    @Override
    public MemoryReconciler forCore(CoreMemoryStore core) {
        return new LlmMemoryReconciler(llm, mapper, enabled, core);
    }

    record Neighbor(String id, String text, boolean pinned) {}
    record Candidate(String text, List<Neighbor> near) {}

    @Override
    public Map<Integer, Decision> decide(List<MemoryCandidate> candidates,
                                         List<List<MemoryEntry>> neighbors) {
        if (!enabled || candidates == null || candidates.isEmpty()) return Map.of();
        List<Candidate> items = new ArrayList<>();
        for (int i = 0; i < candidates.size(); i++) {
            List<Neighbor> near = i >= neighbors.size() ? List.of() : neighbors.get(i).stream()
                    .map(n -> new Neighbor(n.id(), n.text(), n.pinned())).toList();
            items.add(new Candidate(candidates.get(i).text(), near));
        }
        try {
            var reply = PythonWorker.memory("reconcile", Map.of(
                    "core", coreMemory == null ? "" : coreMemory.read(),
                    "items", items, "maxChars", MemoryEntry.TEXT_MAX), Prompts.get("memory-reconcile"), llm);
            Map<Integer, Decision> decisions = mapper.convertValue(reply, new TypeReference<>() {});
            Map<Integer, Decision> safe = new LinkedHashMap<>();
            decisions.forEach((index, d) -> {
                if (index < 0 || index >= items.size() || d == null) return;
                if (UPDATE.equals(d.op()) || DELETE.equals(d.op())) {
                    if (items.get(index).near().stream().noneMatch(n -> n.id().equals(d.targetId()))) return;
                    if (UPDATE.equals(d.op()) && (d.text() == null || d.text().isBlank()
                            || d.text().length() > MemoryEntry.TEXT_MAX)) return;
                } else if (!List.of(CORE_CONFLICT, NOOP, ADD).contains(d.op())) return;
                safe.put(index, d);
            });
            return safe;
        } catch (RuntimeException e) {
            log.warn("记忆对账失败，使用本地合并规则");
            return Map.of();
        }
    }
}
