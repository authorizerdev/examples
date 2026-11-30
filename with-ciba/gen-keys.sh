#!/usr/bin/env sh
# Writes .env with a fresh RS256 key pair for docker-compose.yml.
#
# The payments API verifies tokens against Authorizer's public JWKS, which
# needs an asymmetric key: an HS256 secret cannot be published in a JWKS.
set -eu
cd "$(dirname "$0")"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out private.pem 2>/dev/null
openssl rsa -in private.pem -pubout -out public.pem 2>/dev/null
{
  printf 'JWT_PRIVATE_KEY="%s"\n' "$(cat private.pem)"
  printf 'JWT_PUBLIC_KEY="%s"\n' "$(cat public.pem)"
} > .env
rm -f private.pem public.pem
echo "wrote .env"
