import { Alert, notification } from "ant-design-vue";
import { ref } from "vue";
import PasskeyVerifyButton from "/@/components/passkey-verify-button/index.vue";
import { useFormDialog } from "/@/use/use-dialog";
import { useI18n } from "/src/locales";
import { createAccessApi } from "/@/views/certd/access/api";
import { requestPasskeyAuthentication } from "/@/utils/util.passkey";

/**
 * 高危操作二次验证（TOTP 动态验证码 / Passkey），使用公共表单弹窗样式。
 * 取得验证令牌后执行 action。取消返回 false，保留原表单。
 */
export function useStepUp() {
  const { t } = useI18n();
  const secretAccessApi = createAccessApi("user");
  const { openFormDialog } = useFormDialog();

  function translatePasskeyError(e: any): string {
    const name = e?.name || "";
    const msg = String(e?.message || "");
    if (name === "AbortError") {
      return t("certd.localCa.passkeyCancelled");
    }
    if (name === "NotAllowedError" || /timed out or was not allowed/i.test(msg)) {
      return t("certd.localCa.passkeyNotAllowed");
    }
    if (name === "InvalidStateError" || /already pending/i.test(msg)) {
      return t("certd.localCa.passkeyPending");
    }
    return msg || t("certd.localCa.passkeyFailed");
  }

  async function openStepUp(title: string, warning: string | undefined, action: () => Promise<void>, onClosed?: () => void, forceFresh = true): Promise<boolean> {
    if (!forceFresh && secretAccessApi.HasSecretAccess()) {
      await action();
      return true;
    }
    return await new Promise<boolean>(resolve => {
      let settled = false;
      let closeDialog: (() => void) | null = null;
      const passkeyLoading = ref(false);
      const totpLoading = ref(false);
      const passkeyAbort = new AbortController();
      const finish = (ok: boolean, close = false) => {
        if (settled) {
          return;
        }
        settled = true;
        passkeyAbort.abort();
        if (close) {
          closeDialog?.();
        }
        onClosed?.();
        resolve(ok);
      };
      const handlePasskey = async () => {
        if (settled || passkeyLoading.value || totpLoading.value) {
          return;
        }
        passkeyLoading.value = true;
        try {
          const options = await secretAccessApi.GeneratePasskeyAuthentication();
          if (settled) {
            return;
          }
          const proof = await requestPasskeyAuthentication(options, passkeyAbort.signal);
          if (settled) {
            return;
          }
          if (!proof) {
            throw new Error(t("certd.localCa.passkeyCancelled"));
          }
          await secretAccessApi.VerifyPasskeySecretAccess(proof.credential, proof.challenge);
          if (!settled) {
            await action();
            finish(true, true);
          }
        } catch (e: any) {
          if (!settled) {
            notification.error({ message: translatePasskeyError(e) });
          }
        } finally {
          passkeyLoading.value = false;
        }
      };
      const dialogPromise = openFormDialog({
        title,
        zIndex: 2000,
        body: warning ? () => <Alert type="warning" showIcon message={warning} class="mb-4" /> : undefined,
        wrapper: {
          width: 620,
          slots: {
            "form-body-bottom": () => <PasskeyVerifyButton loading={passkeyLoading.value} disabled={totpLoading.value} onClick={handlePasskey} />,
          },
          onClosed() {
            finish(false);
          },
        },
        initialForm: { verifyCode: "" },
        columns: {
          verifyCode: {
            title: t("certd.localCa.dynamicCode"),
            type: "text",
            form: {
              component: { placeholder: t("certd.localCa.dynamicCodePlaceholder"), autocomplete: "one-time-code" },
              rules: [{ required: true, message: t("certd.localCa.dynamicCodeRequired") }],
              col: { span: 24 },
              helper: {
                render: () => (
                  <div>
                    {t("certd.localCa.twoFactorRequiredPrefix")}
                    <a target="_blank" href="/#/cert/mine/security">
                      {t("certd.localCa.twoFactorRequiredLink")}
                    </a>
                    {t("certd.localCa.twoFactorRequiredSuffix")}
                  </div>
                ),
              },
            },
          },
        },
        async onSubmit(form: { verifyCode: string }) {
          if (settled || passkeyLoading.value || totpLoading.value) {
            return false;
          }
          totpLoading.value = true;
          try {
            await secretAccessApi.VerifySecretAccess(form.verifyCode.trim());
            if (settled) {
              return false;
            }
            await action();
            finish(true);
          } catch (e: any) {
            if (!settled) {
              notification.error({ message: e?.message || t("certd.localCa.passkeyFailed") });
            }
            throw e;
          } finally {
            totpLoading.value = false;
          }
        },
      });
      Promise.resolve(dialogPromise)
        .then((dialog: any) => {
          closeDialog = () => dialog?.close?.();
          if (settled) {
            closeDialog();
          }
        })
        .catch(() => finish(false));
    });
  }

  return { openStepUp };
}
