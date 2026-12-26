package io.github.likeelysia.formalagent.exception;

/** 项目统一异常:网络/解析/配置等问题,统一抛它。 */
public class AgentException extends RuntimeException {          // ← 继承 RuntimeException = 非受检
    private final String userMessage;

    public AgentException(String message) { this(message, message, null); }
    public AgentException(String message, Throwable cause) { this(message, message, cause); }

    public AgentException(String diagnostic, String userMessage, Throwable cause) {
        super(diagnostic, cause);
        this.userMessage = userMessage;
    }

    public String userMessage() { return userMessage; }
}
