# ─── Stage 1: Build & Package ──────────────────────────────────────────────────
FROM eclipse-temurin:17-jdk-jammy AS builder

WORKDIR /build

# Copy Maven wrapper files and dependency descriptors
COPY .mvn/ .mvn
COPY mvnw pom.xml ./

# Ensure maven wrapper is executable
RUN chmod +x ./mvnw

# Pre-download dependencies in a separate layer for faster cached builds
RUN ./mvnw dependency:go-offline -B

# Copy project source code
COPY src ./src

# Build production jar skipping unit tests
RUN ./mvnw clean package -DskipTests -B

# ─── Stage 2: Minimal Production Runtime ───────────────────────────────────────
# Use only the JRE (not the full JDK) in the final image — smaller attack surface and smaller image size.
FROM eclipse-temurin:17-jre-jammy AS runner

WORKDIR /app

# Install curl for container healthcheck
RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

# Run as a dedicated non-root user for security — containers running as root are a security risk
# because a process escape would gain host-level root privileges.
RUN groupadd -r spring && useradd -r -g spring spring

# Copy the compiled jar from builder stage as a standardized app.jar
COPY --from=builder /build/target/*.jar /app/app.jar

# Set ownership
RUN chown -R spring:spring /app

USER spring:spring

# Expose default port
EXPOSE 8080

# Container-optimised JVM flags:
# -XX:+UseContainerSupport  — tells the JVM to read memory limits from Docker cgroups
#                             instead of the host machine's total RAM. Without this, the JVM
#                             would see the full host RAM and set heap sizes far larger than
#                             Render's container actually has, causing OOM kills.
# -XX:MaxRAMPercentage=75.0 — caps heap at 75% of the container's memory allowance,
#                             leaving headroom for Metaspace, thread stacks, and I/O buffers.
# -Djava.security.egd=...   — speeds up SecureRandom initialisation on Linux containers,
#                             preventing startup hangs caused by entropy exhaustion.
ENV PORT=8080 \
    SPRING_PROFILES_ACTIVE=prod \
    JAVA_OPTS="-XX:+UseContainerSupport -XX:MaxRAMPercentage=75.0 -Djava.security.egd=file:/dev/./urandom"

# Docker healthcheck — Render also uses this to know whether the container is ready.
# Every 30 seconds, curl hits the readiness endpoint. If it fails 3 times in a row,
# Docker marks the container unhealthy and Render restarts it.
# That readiness endpoint also pings Redis (see HealthController), so this healthcheck
# doubles as a Redis keepalive — preventing Upstash from dropping idle TCP connections.
HEALTHCHECK --interval=30s --timeout=15s --start-period=20s --retries=3 \
  CMD curl -f http://localhost:${PORT}/ready || exit 1

# Read the PORT environment variable at runtime so Render can inject its own port value.
# exec replaces the shell process with the JVM process, giving signals (SIGTERM) directly
# to the JVM instead of the shell — this enables graceful shutdown.
ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -Dserver.port=${PORT} -jar /app/app.jar"]