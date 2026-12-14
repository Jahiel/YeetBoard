#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Jahiel
# Optional helper: installs Yeetboard on a Debian/Ubuntu-like system with systemd (x86_64 or arm64).
# Usage:  cd YeetBoard && sudo ./deploy/install.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_USER="${SUDO_USER:-$(id -un)}"
# Speech models, "lang=model-name" (https://alphacephei.com/vosk/models — pick "small" ones)
MODELS="${VOSK_MODELS_TO_INSTALL:-fr=vosk-model-small-fr-0.22 en=vosk-model-small-en-us-0.15}"

if [[ $EUID -ne 0 ]]; then echo "Run with sudo"; exit 1; fi
echo "==> Installing in $APP_DIR for user $APP_USER"

echo "==> System packages"
apt-get update -q
apt-get install -y -q ffmpeg python3 python3-venv python3-pip build-essential unzip curl ca-certificates

NODE_MAJOR=$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0)
if [[ "${NODE_MAJOR:-0}" -lt 20 ]]; then
  echo "==> Node.js 22 LTS"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -q nodejs
fi

as_user() { sudo -u "$APP_USER" -H bash -c "cd '$APP_DIR' && $*"; }

echo "==> Node dependencies"
as_user "npm install --omit=dev --no-audit --no-fund"

echo "==> Python venv + Vosk + numpy"
as_user "python3 -m venv .venv && .venv/bin/pip install -q --upgrade pip && .venv/bin/pip install -q vosk numpy"

ENV_MODELS=""
for pair in $MODELS; do
  lang="${pair%%=*}"; model="${pair#*=}"
  ENV_MODELS="${ENV_MODELS:+$ENV_MODELS,}$lang=./models/$model"
  if [[ ! -d "$APP_DIR/models/$model" ]]; then
    echo "==> Downloading speech model $model ($lang)"
    as_user "mkdir -p models && curl -fL -o /tmp/$model.zip https://alphacephei.com/vosk/models/$model.zip && unzip -q -o /tmp/$model.zip -d models && rm /tmp/$model.zip"
  fi
done

if [[ ! -f "$APP_DIR/.env" ]]; then
  as_user "cp .env.example .env && sed -i 's#^VOSK_MODELS=.*#VOSK_MODELS=$ENV_MODELS#' .env"
  chmod 600 "$APP_DIR/.env"
  echo "==> Created .env — edit it and set DISCORD_TOKEN / DISCORD_CLIENT_ID / DISCORD_GUILD_ID"
fi

echo "==> systemd service"
sed -e "s#__APP_DIR__#$APP_DIR#g" -e "s#__APP_USER__#$APP_USER#g" \
  "$APP_DIR/deploy/yeetboard.service" > /etc/systemd/system/yeetboard.service
systemctl daemon-reload
systemctl enable yeetboard >/dev/null

echo
echo "Done. Next steps:"
echo "  1. nano $APP_DIR/.env                  (bot token etc.)"
echo "  2. cd $APP_DIR && npm run check         (diagnostics)"
echo "  3. sudo systemctl start yeetboard"
echo "  4. journalctl -u yeetboard -f    (logs)"
