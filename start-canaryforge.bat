@echo off
setlocal EnableExtensions
title CanaryForge Local Stack
cd /d "%~dp0"

echo [CanaryForge] Checking Docker Desktop...
where docker >nul 2>&1
if errorlevel 1 (
  echo [CanaryForge] ERROR: Docker CLI not found in PATH. Install or start Docker Desktop and retry.
  pause
  exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
  echo [CanaryForge] ERROR: Docker daemon is not running. Start Docker Desktop and retry.
  pause
  exit /b 1
)

echo [CanaryForge] Starting Postgres, Redis, and Prometheus...
call pnpm run infra:up
if errorlevel 1 (
  echo [CanaryForge] ERROR: Failed to start Docker infrastructure.
  pause
  exit /b 1
)

echo [CanaryForge] Opening http://localhost:5173 in your browser shortly...
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 4; Start-Process 'http://localhost:5173'"

echo [CanaryForge] Starting API (4000), Proxy (8080), and Web (5173)...
echo [CanaryForge] Press Ctrl+C to stop the dev servers. Run stop-canaryforge.bat afterwards to stop Docker infra.
call pnpm run dev:all
if errorlevel 1 (
  pause
  exit /b 1
)
