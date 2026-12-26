package io.github.likeelysia.formalagent.usage;

import io.github.likeelysia.formalagent.exception.AgentException;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** AI 调用的配额检查、估算和记账。管理员不受额度限制。 */
@Component
public class UsageService {

    private final UsageStore store;
    private final int globalMonthly;
    private final long inputMicrosPerMillion;
    private final long outputMicrosPerMillion;

    public UsageService(UsageStore store,
                        @Value("${fa.billing.global-monthly-requests:5000}") int globalMonthly,
                        @Value("${fa.billing.input-cents-per-million:0}") long inputCentsPerMillion,
                        @Value("${fa.billing.output-cents-per-million:0}") long outputCentsPerMillion) {
        this.store = store;
        this.globalMonthly = Math.max(0, globalMonthly);
        this.inputMicrosPerMillion = Math.max(0, inputCentsPerMillion) * 10_000L;
        this.outputMicrosPerMillion = Math.max(0, outputCentsPerMillion) * 10_000L;
    }

    /** 单实例按开始日一次性检查并占用个人、全站额度。锁内没有网络请求。 */
    public Reservation reserve(String userId, boolean admin, int units) {
        int need = Math.max(1, units);
        synchronized (store) {
            String date = store.today();
            if (!admin) check(userId, date, need);
            store.add(date, userId, need, 0, 0, 0);
            return new Reservation(userId, date, need);
        }
    }

    private void check(String userId, String date, int need) {
        String period = date.substring(0, 7);
        UsageStore.Quota quota = store.quota(userId);
        UsageStore.Usage today = store.usage(userId, date);
        UsageStore.Usage month = store.monthUsage(userId, period);
        if (quota.dailyRequests() > 0 && today.requests() + need > quota.dailyRequests()) {
            throw new AgentException("今日 AI 调用额度已用完（" + quota.dailyRequests()
                    + " 次），请联系管理员增加额度。");
        }
        if (quota.monthlyRequests() > 0 && month.requests() + need > quota.monthlyRequests()) {
            throw new AgentException("本月 AI 调用额度已用完（" + quota.monthlyRequests()
                    + " 次），请联系管理员增加额度。");
        }
        if (globalMonthly > 0 && store.globalMonthRequests(period) + need > globalMonthly) {
            throw new AgentException("全站本月 AI 调用额度已用完，请稍后再试。");
        }
    }

    public final class Reservation {
        private final String userId;
        private final String date;
        private final int units;
        private boolean closed;

        private Reservation(String userId, String date, int units) {
            this.userId = userId;
            this.date = date;
            this.units = units;
        }

        /** 调用已经发起，即便模型失败也沿用原有计次规则。结算只追加 token 和费用。 */
        public void finish(String question, String answer) {
            finish(units, question, answer);
        }

        /** 多图批次提前退出时，只保留实际进入识图或解题的次数。 */
        public synchronized void finish(int used, String question, String answer) {
            if (closed) return;
            if (used < 0 || used > units) throw new IllegalArgumentException("调用次数不符合预留数量");
            if (used == 0) {
                cancelBeforeStart();
                return;
            }
            long input = estimateTokens(question);
            long output = estimateTokens(answer);
            long cost = (input * inputMicrosPerMillion + output * outputMicrosPerMillion) / 1_000_000L;
            store.add(date, userId, used - units, input, output, cost);
            closed = true;
        }

        /** 仅限排队拒绝、派发失败等尚未开始的工作。 */
        public synchronized void cancelBeforeStart() {
            if (closed) return;
            store.add(date, userId, -units, 0, 0, 0);
            closed = true;
        }
    }

    public Map<String, Object> view(String userId) {
        Map<String, Object> body = new LinkedHashMap<>(store.view(userId));
        body.put("defaultDailyRequests", store.defaultsDaily());
        body.put("defaultMonthlyRequests", store.defaultsMonthly());
        body.put("globalMonthlyRequests", globalMonthly);
        body.put("globalMonthRequests", store.globalMonthRequests());
        return body;
    }

    public void setQuota(String userId, int daily, int monthly) {
        store.setQuota(userId, daily, monthly);
    }

    /** 粗略估算：非 ASCII 按 1 字≈1 token，ASCII 按 4 字符≈1 token。 */
    static long estimateTokens(String text) {
        if (text == null || text.isBlank()) return 0;
        long nonAscii = 0, ascii = 0;
        for (int i = 0; i < text.length(); i++) {
            if (text.charAt(i) > 127) nonAscii++; else ascii++;
        }
        return Math.max(1, nonAscii + (ascii + 3) / 4);
    }
}
