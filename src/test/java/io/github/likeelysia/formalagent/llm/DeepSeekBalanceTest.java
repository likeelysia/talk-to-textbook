package io.github.likeelysia.formalagent.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.math.BigDecimal;
import java.time.Clock;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

class DeepSeekBalanceTest {
    final ObjectMapper mapper = new ObjectMapper();
    final AtomicLong now = new AtomicLong(10000);
    DeepSeekBalance service(Supplier<JsonNode> source) {
        Clock clock = mock(Clock.class);
        when(clock.millis()).thenAnswer(inv -> now.get());
        return new DeepSeekBalance(clock, source, BigDecimal.valueOf(5), BigDecimal.ONE);
    }
    JsonNode entry(String currency, String balance) {
        var root = mapper.createObjectNode().put("is_available", true);
        root.putArray("balance_infos").addObject().put("currency", currency).put("total_balance", balance);
        return root;
    }
    @Test void boundariesAndMixedCurrencies() {
        assertThat(service(() -> entry("CNY","5.00")).get(false).state()).isEqualTo("low");
        assertThat(service(() -> entry("CNY","5.001")).get(false).state()).isEqualTo("normal");
        assertThat(service(() -> entry("USD","0.99")).get(false).state()).isEqualTo("low");
        var both = entry("USD","2.00");
        ((com.fasterxml.jackson.databind.node.ArrayNode)both.get("balance_infos")).add(entry("CNY","0").at("/balance_infos/0"));
        assertThat(service(() -> both).get(false).state()).isEqualTo("normal");
        assertThat(service(() -> mapper.createObjectNode().put("is_available",false)).get(false).state()).isEqualTo("empty");
    }
    @Test void unknownIsNotEmpty() {
        assertThat(service(() -> {throw new RuntimeException("private");}).get(false).state()).isEqualTo("unknown");
        assertThat(service(() -> null).get(false).state()).isEqualTo("unknown");
        for (String invalid : List.of("","NaN","1e299","bad"))
            assertThat(service(() -> entry("CNY", invalid)).get(false).state()).isEqualTo("unknown");
    }
    @Test void cacheRefreshAndRecovery() {
        AtomicInteger calls = new AtomicInteger();
        var balance = service(() -> { calls.incrementAndGet(); return entry("CNY","10"); });
        balance.get(false);
        balance.get(true);
        now.addAndGet(60000);
        balance.get(false);
        assertThat(calls.get()).isOne();
        balance.exhausted();
        assertThat(balance.get(false).state()).isEqualTo("empty");
        now.addAndGet(5001);
        assertThat(balance.get(true).state()).isEqualTo("normal");
        assertThat(calls.get()).isEqualTo(2);
    }
    @Test void lateResultCannotUndo402() {
        var ref = new java.util.concurrent.atomic.AtomicReference<DeepSeekBalance>();
        ref.set(service(() -> {ref.get().exhausted(); return entry("USD","50");}));
        assertThat(ref.get().get(true).state()).isEqualTo("empty");
    }
    @Test void neverSendCompatibleProviderKeysToOfficialEndpoint() {
        assertThat(DeepSeekBalance.official("https://api.deepseek.com/v1/chat/completions")).isTrue();
        assertThat(DeepSeekBalance.official("https://api.deepseek.com/chat/completions")).isTrue();
        assertThat(DeepSeekBalance.official("https://api.deepseek.com.example.com/chat/completions")).isFalse();
        assertThat(service(null).get(false).state()).isEqualTo("unsupported");
    }
}
