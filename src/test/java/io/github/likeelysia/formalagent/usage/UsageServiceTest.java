package io.github.likeelysia.formalagent.usage;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class UsageServiceTest {
    @TempDir Path temp;

    @Test void enforcesDailyQuotaAndRecordsUsage() {
        var store = new UsageStore(new ObjectMapper(), temp.resolve("usage.json").toString(), 2, 10, 100);
        var service = new UsageService(store, 100, 0, 0);
        service.reserve("u1", false, 1).finish("a bank", "银行");
        service.reserve("u1", false, 1).finish("a bank", "银行");
        assertThat(store.todayUsage("u1").requests()).isEqualTo(2);
        assertThatThrownBy(() -> service.reserve("u1", false, 1))
                .hasMessageContaining("今日");
    }

    @Test void adminAndZeroQuotaAreUnlimited() {
        var store = new UsageStore(new ObjectMapper(), temp.resolve("usage.json").toString(), 1, 1, 1);
        var service = new UsageService(store, 100, 0, 0);
        service.reserve("u1", true, 5).finish("x", "y");
        service.reserve("u1", true, 10);
        service.setQuota("u1", 0, 0);
        service.reserve("u1", false, 10);
        assertThat(store.quota("u1").dailyRequests()).isZero();
    }
}
