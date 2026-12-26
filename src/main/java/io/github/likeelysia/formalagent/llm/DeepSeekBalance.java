package io.github.likeelysia.formalagent.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.likeelysia.formalagent.config.ApiKeys;
import io.github.likeelysia.formalagent.config.AppConfig;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** 管理页按需查询。余额接口与聊天分开，查询失败不阻塞问答。 */
@Component
public final class DeepSeekBalance {
    public record Status(String state, Map<String, String> amounts, long checkedAt) {}
    private final AtomicReference<Status> last = new AtomicReference<>();
    private final Clock clock;
    private final Supplier<JsonNode> query;
    private final Map<String, BigDecimal> thresholds;

    @Autowired
    public DeepSeekBalance(AppConfig config, ObjectMapper mapper,
                           @Value("${fa.billing.low-cny:5}") BigDecimal cny,
                           @Value("${fa.billing.low-usd:1}") BigDecimal usd) {
        this(Clock.systemUTC(), officialQuery(config.deepseek(), mapper), cny, usd);
    }

    DeepSeekBalance(Clock clock, Supplier<JsonNode> query, BigDecimal cny, BigDecimal usd) {
        this.clock = clock;
        this.query = query;
        thresholds = Map.of("CNY", cny, "USD", usd);
    }

    private static Supplier<JsonNode> officialQuery(AppConfig.Deepseek config, ObjectMapper mapper) {
        // 自定义兼容接口的密钥绝不发送给 DeepSeek。固定目标且禁止重定向。
        if (config == null || !official(config.apiUrl())) return null;
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
                .followRedirects(HttpClient.Redirect.NEVER).build();
        return () -> {
            String key = ApiKeys.resolve(config.apiKey(), config.apiKeyEnv());
            var request = HttpRequest.newBuilder(URI.create("https://api.deepseek.com/user/balance"))
                    .header("Authorization", "Bearer " + key).header("Accept", "application/json")
                    .timeout(Duration.ofSeconds(6)).GET().build();
            var response = HttpCalls.send(client, request, HttpResponse.BodyHandlers.ofString(), 6);
            if (response.statusCode() != 200) return null;
            try { return mapper.readTree(response.body()); }
            catch (com.fasterxml.jackson.core.JsonProcessingException ignored) { return null; }
        };
    }

    static boolean official(String url) {
        return url != null && url.matches("https://api[.]deepseek[.]com/(v1/)?chat/completions/?");
    }

    /** 402 立即覆盖缓存，不能被先发后到的旧查询覆盖。 */
    void exhausted() {
        if (query != null) last.set(new Status("empty", Map.of(), clock.millis()));
    }

    public synchronized Status get(boolean refresh) {
        if (query == null) return new Status("unsupported", Map.of(), clock.millis());
        Status previous = last.get();
        if (previous != null) {
            long age = clock.millis() - previous.checkedAt();
            long ttl = refresh ? 5000 : "normal".equals(previous.state()) ? 300000 : 30000;
            if (age >= 0 && age < ttl) return previous;
        }
        Status next;
        try {
            next = parse(query.get());
        } catch (RuntimeException ignored) {
            next = new Status("unknown", Map.of(), clock.millis());
        }
        last.compareAndSet(previous, next);
        return last.get();
    }

    private Status parse(JsonNode root) {
        if (root == null || !root.path("is_available").isBoolean())
            return new Status("unknown", Map.of(), clock.millis());
        if (!root.get("is_available").booleanValue())
            return new Status("empty", Map.of(), clock.millis());
        if (!root.path("balance_infos").isArray())
            return new Status("unknown", Map.of(), clock.millis());
        var amounts = new LinkedHashMap<String, String>();
        boolean enough = false;
        for (JsonNode item : root.path("balance_infos")) {
            String unit = item.path("currency").asText();
            BigDecimal threshold = thresholds.get(unit);
            String raw = item.path("total_balance").asText();
            if (threshold == null || !raw.matches("-?[0-9]{1,16}([.][0-9]{1,12})?") || amounts.containsKey(unit))
                return new Status("unknown", Map.of(), clock.millis());
            BigDecimal amount = new BigDecimal(raw);
            amounts.put(unit, amount.toPlainString());
            if (amount.compareTo(threshold) > 0) enough = true;
        }
        String state = amounts.isEmpty() ? "unknown" : enough ? "normal" : "low";
        return new Status(state, Map.copyOf(amounts), clock.millis());
    }
}
