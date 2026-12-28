package gateway

import (
	"net/http"
	"strings"
	"testing"
)

func TestGuestShareDoesNotUseOwnerSession(t *testing.T) {
	f := newFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("X-OpenBear-Gateway-Key") != "" || r.Header.Get("X-OpenBear-Gateway-Session") != "" || r.Header.Get("X-OpenBear-Context") != "" || r.URL.RawQuery != "" {
			t.Error("guest received credentials or query data")
		}
		w.Header().Set("Set-Cookie", "ignored=1")
		w.Write([]byte(r.URL.Path))
	})
	base := f.public.URL + "/i/a"
	for _, path := range []string{"/inner-app-share", "/inner-app-share.js", "/inner-app-share.css"} {
		res, body := request(t, "GET", base+path, nil, map[string]string{"Sec-Fetch-Site": "cross-site", "Cookie": "dummy=1"})
		requireStatus(t, res, body, 200)
		if string(body) != path || res.Header.Get("Set-Cookie") != "" || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("unexpected guest page response")
		}
	}
	for _, action := range []string{"open", "alive"} {
		res, body := request(t, "POST", base+"/api/inner-app-guest", map[string]string{"action": action}, map[string]string{"Origin": f.public.URL, "Authorization": "unused", "X-OpenBear-Context": "unused"})
		requireStatus(t, res, body, 200)
		if string(body) != "/api/inner-app-guest" {
			t.Fatal("wrong upstream")
		}
	}
	before := f.hits.Load()
	for _, path := range []string{"/i/a/assets/private.js", "/i/a/api/inner-apps", "/i/a/inner-app-share/extra", "/i/other/inner-app-share", "/i/a/api/inner-app-guest", "/i/a/inner-app-share?x=1"} {
		res, body := request(t, "GET", f.public.URL+path, nil, nil)
		requireStatus(t, res, body, 404)
	}
	res, body := request(t, "POST", base+"/api/inner-app-guest", map[string]string{"action": "open"}, map[string]string{"Origin": "https://other.invalid"})
	requireStatus(t, res, body, 403)
	res, body = request(t, "POST", base+"/api/inner-app-guest", map[string]string{"token": strings.Repeat("x", 8192)}, map[string]string{"Origin": f.public.URL})
	requireStatus(t, res, body, 413)
	if f.hits.Load() != before {
		t.Fatal("unexpected upstream request")
	}
}
