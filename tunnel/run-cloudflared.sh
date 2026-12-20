#!/bin/bash
# Pemakaian: ./run-cloudflared.sh TOKEN_TUNNEL_ANDA
set -e
if [ -z "$1" ]; then echo "Isi token tunnel: ./run-cloudflared.sh TOKEN"; exit 1; fi
docker run -d --name cloudflared --restart always --network host \
  cloudflare/cloudflared:latest tunnel --no-autoupdate run --token "$1"
