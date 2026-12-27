#!/usr/bin/env bash
set -euo pipefail

# One-command self-hosted Coturn (STUN + TURN) installer for Kōmō VPS (komochat.tech)
# Usage: sudo bash scripts/setup-turn.sh [domain]
# Default domain: komochat.tech

DOMAIN="${1:-komochat.tech}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${APP_DIR}/.env"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (sudo bash scripts/setup-turn.sh ${DOMAIN})"
  exit 1
fi

echo "==> Installing coturn..."
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y coturn curl openssl

PUBLIC_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org || hostname -I | awk '{print $1}')"
PRIVATE_IP="$(hostname -I | awk '{print $1}')"
TURN_SECRET="$(openssl rand -hex 32)"

CERT_FILE="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
KEY_FILE="/etc/letsencrypt/live/${DOMAIN}/privkey.pem"

echo "==> Writing /etc/turnserver.conf for ${DOMAIN} (${PUBLIC_IP})..."
cat > /etc/turnserver.conf <<EOF
listening-port=3478
tls-listening-port=5349
listening-ip=0.0.0.0
external-ip=${PUBLIC_IP}/${PRIVATE_IP}
realm=${DOMAIN}
server-name=${DOMAIN}
fingerprint
use-auth-secret
static-auth-secret=${TURN_SECRET}
total-quota=200
bps-capacity=0
stale-nonce=600
min-port=49152
max-port=65535
no-multicast-peers
no-loopback-peers
no-cli
no-tlsv1
no-tlsv1_1
log-file=/var/log/turnserver.log
simple-log
EOF

if [[ -f "${CERT_FILE}" && -f "${KEY_FILE}" ]]; then
  {
    echo "cert=${CERT_FILE}"
    echo "pkey=${KEY_FILE}"
  } >> /etc/turnserver.conf
  echo "==> TLS cert attached from ${CERT_FILE}"
else
  echo "==> No Let's Encrypt cert found at ${CERT_FILE} (UDP/TCP 3478 active; add cert later for TURNS 5349)"
fi

if [[ -f /etc/default/coturn ]]; then
  sed -i 's/^#*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn || true
fi

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "==> Opening TURN firewall ports in UFW..."
  ufw allow 3478/tcp || true
  ufw allow 3478/udp || true
  ufw allow 5349/tcp || true
  ufw allow 49152:65535/udp || true
fi

echo "==> Updating ${ENV_FILE} with TURN_HOST and TURN_SECRET..."
touch "${ENV_FILE}"
grep -vE '^(TURN_HOST|TURN_SECRET|TURN_ALLOW_FALLBACK)=' "${ENV_FILE}" > "${ENV_FILE}.tmp" || true
{
  echo "TURN_HOST=${DOMAIN}"
  echo "TURN_SECRET=${TURN_SECRET}"
  echo "TURN_ALLOW_FALLBACK=1"
} >> "${ENV_FILE}.tmp"
mv "${ENV_FILE}.tmp" "${ENV_FILE}"

systemctl enable coturn
systemctl restart coturn
sleep 1
systemctl is-active --quiet coturn && echo "==> coturn is RUNNING on ${DOMAIN} (${PUBLIC_IP})" || {
  echo "ERROR: coturn failed to start. Check /var/log/turnserver.log"
  exit 1
}

echo ""
echo "DONE! Now restart Kōmō:"
echo "  cd ${APP_DIR} && pm2 restart komochat"
echo "Test endpoint:"
echo "  curl -s https://${DOMAIN}/api/rtc-config"
