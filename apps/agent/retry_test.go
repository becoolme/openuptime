package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// try sends one report to a server that gives each answer in turn (0 drops the connection) and returns the report ids it saw.
func try(t *testing.T, interval time.Duration, answers ...int) (ids []string, slept []time.Duration, next time.Duration, err error) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var got report
		if err := json.NewDecoder(req.Body).Decode(&got); err != nil {
			t.Errorf("body: %v", err)
		}
		if len(ids) >= len(answers) {
			t.Errorf("more than %d tries", len(answers))
			return
		}
		code := answers[len(ids)]
		ids = append(ids, got.ReportID)
		if code == 0 {
			panic(http.ErrAbortHandler)
		}
		w.WriteHeader(code)
		_, _ = w.Write([]byte(`{"interval":120}`))
	}))
	defer srv.Close()
	r := &report{ReportID: newReportID()}
	next, err = sendWithRetry(srv.Client(), config{key: "oua_test", endpoint: srv.URL}, r, interval, func(d time.Duration) { slept = append(slept, d) })
	return ids, slept, next, err
}

func TestRetriesPassingFailures(t *testing.T) {
	ids, slept, next, err := try(t, time.Minute, 500, 0, 200)
	if err != nil || next != 2*time.Minute {
		t.Fatalf("got %s, %v", next, err)
	}
	if len(ids) != 3 || len(ids[0]) != 32 || ids[0] != ids[1] || ids[1] != ids[2] {
		t.Errorf("every try must carry the same id: %q", ids)
	}
	for i, d := range slept {
		if d < retryDelays[i]/2 || d >= retryDelays[i]*3/2 {
			t.Errorf("wait %d was %s", i, d)
		}
	}
	if newReportID() == newReportID() {
		t.Error("two reports got one id")
	}
}

func TestGivesUpAfterTheLastRetry(t *testing.T) {
	ids, _, _, err := try(t, time.Minute, 503, 503, 503)
	var status *statusError
	if len(ids) != 3 || !errors.As(err, &status) || status.code != 503 {
		t.Errorf("%d tries, %v", len(ids), err)
	}
}

func TestDoesNotRetryARefusedReport(t *testing.T) {
	for _, code := range []int{400, 401, 402, 429} {
		ids, slept, _, err := try(t, time.Minute, code)
		if len(ids) != 1 || len(slept) != 0 || err == nil {
			t.Errorf("HTTP %d: %d tries, %v", code, len(ids), err)
		}
		if (code == 401) != errors.Is(err, errInvalidKey) {
			t.Errorf("HTTP %d: %v", code, err)
		}
	}
}

func TestStartsNoRetryWhenTheNextReportIsDue(t *testing.T) {
	if ids, _, _, err := try(t, time.Second, 500); len(ids) != 1 || err == nil {
		t.Errorf("%d tries, %v", len(ids), err)
	}
}
