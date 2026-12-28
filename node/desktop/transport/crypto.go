package transport

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"sync"
	"time"
)

func JSONBytes(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func RandomID() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func Hash(b []byte) string {
	h := sha256.Sum256(b)
	return base64.RawURLEncoding.EncodeToString(h[:])
}

func MakeCert(ip string, validFor time.Duration) (tls.Certificate, error) {
	if validFor <= 0 {
		validFor = 48 * time.Hour
	}
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	n, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return tls.Certificate{}, err
	}
	cert := &x509.Certificate{
		SerialNumber: n,
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(validFor),
		IPAddresses:  []net.IP{net.ParseIP(ip)},
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &k.PublicKey, k)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: k}, err
}

// Box provides ordered AES-256-GCM encryption per session direction.
type Box struct {
	key cipher.AEAD
	seq uint64
	mu  sync.Mutex
}

func Derive(ticket, challenge, dir string) *Box {
	h := hmac.New(sha256.New, []byte(ticket))
	h.Write([]byte("BearDesk/1/" + dir + "/" + challenge))
	block, _ := aes.NewCipher(h.Sum(nil))
	a, _ := cipher.NewGCM(block)
	return &Box{key: a}
}

func (b *Box) Seal(p []byte) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.seq++
	n := make([]byte, 12, 12+len(p)+16)
	binary.BigEndian.PutUint64(n[4:], b.seq)
	return b.key.Seal(n, n, p, nil)
}

func (b *Box) Open(p []byte) ([]byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(p) < 29 || len(p) > MaxPacketSize+64 || binary.BigEndian.Uint32(p) != 0 || binary.BigEndian.Uint64(p[4:]) != b.seq+1 {
		return nil, errors.New("invalid sequence")
	}
	d, e := b.key.Open(nil, p[:12], p[12:], nil)
	if e == nil {
		b.seq++
	}
	return d, e
}
