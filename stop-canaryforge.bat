@echo off
setlocal EnableExtensions
title Stop CanaryForge Infra
cd /d "%~dp0"

echo [CanaryForge] Stopping Postgres, Redis, and Prometheus (freeing ports 5432, 6379, 9090)...
call pnpm run infra:down
if errorlevel 1 (
  echo [CanaryForge] ERROR: Failed to stop Docker infrastructure. Make sure Docker Desktop is running.
  pause
  exit /b 1
)

echo [CanaryForge] Infrastructure stopped cleanly. Ports 5432, 6379, and 9090 are free.
pause
