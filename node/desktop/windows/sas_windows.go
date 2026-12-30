package windesk

import (
	"errors"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
)

// SendSAS has no return value. Before reporting dispatch, require the
// existing service execution context and a policy allowing service calls.
// This check never creates, sets or repairs policy.
func CheckServiceSAS() error {
	service, err := svc.IsWindowsService()
	user, userErr := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || !service || userErr != nil || !user.User.Sid.IsWellKnown(windows.WinLocalSystemSid) {
		return errors.New("desktop_sas_unsupported")
	}
	policy, err := registry.OpenKey(registry.LOCAL_MACHINE, policyRegPath, registry.QUERY_VALUE)
	if err != nil {
		return errors.New("desktop_sas_policy_denied")
	}
	defer policy.Close()
	return serviceSASPolicy(policy.GetIntegerValue(sasRegName))
}

func serviceSASPolicy(value uint64, kind uint32, err error) error {
	// 1: services, 3: services and ease-of-access applications.
	if err != nil || kind != registry.DWORD || (value != 1 && value != 3) {
		return errors.New("desktop_sas_policy_denied")
	}
	return nil
}
