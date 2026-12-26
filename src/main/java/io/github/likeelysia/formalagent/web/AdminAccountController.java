package io.github.likeelysia.formalagent.web;

import io.github.likeelysia.formalagent.account.Account;
import io.github.likeelysia.formalagent.account.AccountService;
import io.github.likeelysia.formalagent.exception.AgentException;
import io.github.likeelysia.formalagent.usage.UsageService;
import io.github.likeelysia.formalagent.llm.DeepSeekBalance;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.RequestParam;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/** 管理员创建/停用/重置邀请账号；不开放注册，不返回密码哈希。 */
@RestController
@RequestMapping("/api/admin/accounts")
public class AdminAccountController {

    private final AccountService accounts;
    private final CurrentUser currentUser;

    @Autowired(required = false)
    private UsageService usage;

    public AdminAccountController(AccountService accounts, CurrentUser currentUser) {
        this.accounts = accounts;
        this.currentUser = currentUser;
    }

    @GetMapping
    public Map<String, Object> list(Authentication auth) {
        requireAdmin(auth);
        List<AccountView> views = accounts.list().stream().map(AccountView::of).toList();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("count", views.size());
        body.put("accounts", views);
        return body;
    }

    @Autowired
    private DeepSeekBalance balance;

    @GetMapping("/balance")
    public ResponseEntity<DeepSeekBalance.Status> balance(Authentication auth,
            @RequestParam(defaultValue = "false") boolean refresh) {
        requireAdmin(auth);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(balance.get(refresh));
    }

    @GetMapping("/usage")
    public Map<String, Object> usage(Authentication auth) {
        requireAdmin(auth);
        Map<String, Object> users = new LinkedHashMap<>();
        if (usage != null) {
            accounts.list().forEach(a -> users.put(a.userId(), usage.view(a.userId())));
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("users", users);
        body.put("globalMonthRequests", usage == null ? 0 : usage.view("").get("globalMonthRequests"));
        body.put("globalMonthlyRequests", usage == null ? 0 : usage.view("").get("globalMonthlyRequests"));
        return body;
    }

    @PostMapping("/{id}/quota")
    public Map<String, Object> setQuota(Authentication auth, @PathVariable String id,
                                        @RequestBody(required = false) QuotaRequest req) {
        requireAdmin(auth);
        if (usage == null) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "用量服务未启用");
        if (req == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请求不能为空");
        accounts.requireById(id);
        usage.setQuota(id, req.dailyRequests() == null ? 0 : req.dailyRequests(),
                req.monthlyRequests() == null ? 0 : req.monthlyRequests());
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("userId", id);
        body.put("usage", usage.view(id));
        return body;
    }

    @PostMapping
    public AccountView create(Authentication auth, @RequestBody(required = false) CreateRequest req) {
        requireAdmin(auth);
        if (req == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请求不能为空");
        Account account = accounts.createInvite(req.username(), req.password(), req.role());
        return AccountView.of(account);
    }

    @PostMapping("/{id}/disable")
    public AccountView disable(Authentication auth, @PathVariable String id) {
        requireAdmin(auth);
        accounts.setEnabled(id, false);
        return AccountView.of(accounts.requireById(id));
    }

    @PostMapping("/{id}/enable")
    public AccountView enable(Authentication auth, @PathVariable String id) {
        requireAdmin(auth);
        accounts.setEnabled(id, true);
        return AccountView.of(accounts.requireById(id));
    }

    @PostMapping("/{id}/reset-password")
    public Map<String, Object> resetPassword(Authentication auth, @PathVariable String id,
                                             @RequestBody(required = false) ResetRequest req) {
        requireAdmin(auth);
        if (req == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请求不能为空");
        accounts.resetPassword(id, req.password());
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("userId", id);
        body.put("reset", true);
        body.put("sessionsInvalidated", true);
        return body;
    }

    private void requireAdmin(Authentication auth) {
        try {
            if (!currentUser.admin(auth)) {
                throw new ResponseStatusException(HttpStatus.FORBIDDEN, "需要管理员");
            }
        } catch (AgentException e) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "未登录");
        }
    }

    public record CreateRequest(String username, String password, String role) {
    }

    public record ResetRequest(String password) {
    }

    public record QuotaRequest(Integer dailyRequests, Integer monthlyRequests) {
    }

    public record AccountView(String userId, String username, boolean enabled, String role,
                              long createdAt, long sessionVersion) {
        static AccountView of(Account account) {
            return new AccountView(account.userId(), account.username(), account.enabled(),
                    account.role(), account.createdAt(), account.sessionVersion());
        }
    }
}
