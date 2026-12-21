import { Alert, notification } from "ant-design-vue";
import { ref } from "vue";
import PasskeyVerifyButton from "/@/components/passkey-verify-button/index.vue";
import { useFormDialog } from "/@/use/use-dialog";
import { useI18n } from "/src/locales";
import { createAccessApi } from "/@/views/certd/access/api";
import { buildPasskeyAuthenticationPublicKey, serializePasskeyAuthenticationCredential } from "/@/utils/util.passkey";

/**
 * 高危操作二次验证（TOTP 动态验证码 / Passkey），使用公共表单弹窗样式。
 * 验证通过后执行 action 并签发 secret_access token；取消返回 false，不替换原表单对话框。
 */
export function useStepUp() {
  const { t } = useI18n();
  const secretAccessApi = createAccessApi("user");
  const { openFormDialog } = useFormDialog();
  let passkeyAbort: AbortController | null = null;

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

  async function openStepUp(title: string, warning: string, action: () => Promise<void>, onClosed?: () => void, forceFresh = true): Promise<boolean> {
    if (!forceFresh && secretAccessApi.HasSecretAccess()) {
      await action();
      return true;
    }
    return await new Promise<boolean>(resolve => {
      let settled = false;
      let closeDialog: (() => void) | null = null;
      const passkeyLoading = ref(false);
      const finish = (ok: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        passkeyAbort?.abort();
        closeDialog?.();
        onClosed?.();
        resolve(ok);
      };
      const runAction = async () => {
        await action();
        finish(true);
      };
      const verifyPasskey = async () => {
        const options = await secretAccessApi.GeneratePasskeyAuthentication();
        passkeyAbort?.abort();
        passkeyAbort = new AbortController();
        let credential: any;
        try {
          credential = await (navigator.credentials as any).get({
            publicKey: buildPasskeyAuthenticationPublicKey(options),
            signal: passkeyAbort.signal,
          });
        } catch (e: any) {
          throw new Error(translatePasskeyError(e));
        }
        if (!credential) {
          throw new Error(t("certd.localCa.passkeyCancelled"));
        }
        await secretAccessApi.VerifyPasskeySecretAccess(serializePasskeyAuthenticationCredential(credential), options.challenge);
        await runAction();
      };
      const handlePasskey = async () => {
        passkeyLoading.value = true;
        try {
          await verifyPasskey();
        } catch (e: any) {
          notification.error({ message: e?.message || t("certd.localCa.passkeyFailed") });
        } finally {
          passkeyLoading.value = false;
        }
      };
      const dialogPromise = openFormDialog({
        title,
        zIndex: 2000,
        body: () => <Alert type="warning" showIcon message={warning} class="mb-4" />,
        wrapper: {
          width: 420,
          slots: {
            "form-body-bottom": () => <PasskeyVerifyButton loading={passkeyLoading.value} onClick={handlePasskey} />,
          },
          onClosed() {
            if (!settled) {
              settled = true;
              passkeyAbort?.abort();
              onClosed?.();
              resolve(false);
            }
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
        async onSubmit(form: any) {
          try {
            await secretAccessApi.VerifySecretAccess(String(form.verifyCode || "").trim());
            await action();
            settled = true;
            onClosed?.();
            resolve(true);
          } catch (e: any) {
            notification.error({ message: e?.message || t("certd.localCa.passkeyFailed") });
            throw e;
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
        .catch(() => {
          if (!settled) {
            settled = true;
            onClosed?.();
            resolve(false);
          }
        });
    });
  }

  return { openStepUp };
}
