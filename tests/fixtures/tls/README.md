# Test TLS material

`cert.pem` and `key.pem` are a throwaway self-signed certificate for
`db.test` and `127.0.0.1`, used by `tests/network/tunnel.test.ts` to prove that
TLS through the CONNECT tunnel verifies the database hostname. They are test
fixtures, valid for ten years, and not used outside the suite.

Regenerate them with:

```bash
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout key.pem -out cert.pem -days 3650 \
  -subj "/CN=db.test" -addext "subjectAltName=DNS:db.test,IP:127.0.0.1"
```
