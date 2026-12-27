import { Component, useState, type ReactNode } from "react";
import { QRCodeSVG } from "@rc-component/qrcode";
import { useI18n } from "@/i18n";

// Failure to encode a device URL must leave the manual challenge available.
class OptionalQr extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function RadiusDeviceLogin({ url, expiresAt }: { url: string; expiresAt?: number }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const open = async () => {
    if (expiresAt !== undefined && Date.now() >= expiresAt) return;
    try {
      if (window.piBridge) await window.piBridge.openExternal(url);
      else window.open(url, "_blank", "noopener,noreferrer");
      setFailed(false);
    } catch {
      // Native errors can contain the entire short-lived address.
      setFailed(true);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-4">
      {url.length <= 1024 && (
        <OptionalQr>
          <QRCodeSVG
            value={url}
            size={172}
            level="M"
            marginSize={4}
            title={t("radiusDeviceQr", "Radius sign-in QR code")}
          />
        </OptionalQr>
      )}
      <div style={{ flex: "1 1 170px" }}>
        <p className="text-xs text-text-muted mb-3">
          {t(
            "radiusDeviceVerify",
            "Check that the code on the verification page matches the one below before approving.",
          )}
        </p>
        <button
          type="button"
          onClick={open}
          className="rounded-md bg-accent px-3 py-2 text-xs font-medium cursor-pointer"
          style={{ color: "var(--on-accent)" }}
        >
          {t("radiusOpenDeviceLink", "Open prefilled link")}
        </button>
        {failed && (
          <p role="alert" className="text-xs mt-2">
            {t("radiusDeviceLinkFailed", "Could not open the link. Use the manual code below.")}
          </p>
        )}
      </div>
    </div>
  );
}
