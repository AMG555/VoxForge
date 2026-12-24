import React from 'react';
import { AlertTriangle, ExternalLink, Globe } from 'lucide-react';
import { isTauriRuntime, openExternalUrl } from '../../services/desktopBridge';
import { ConsentModal } from '../common/ConsentModal';

export interface SidecarLicensePrompt {
  backend: 'auto' | 'omnivoice' | 'indicf5';
  port: number;
  name: string;
  license: string;
  licenseUrl: string;
}

export interface VoiceLabConsentModalsProps {
  showEdgeCloudModal: boolean;
  onCloseEdgeCloud: () => void;
  onConfirmEdgeCloud: () => void;
  sidecarLicensePrompt: SidecarLicensePrompt | null;
  onCloseSidecarLicense: () => void;
  onConfirmSidecarLicense: (prompt: SidecarLicensePrompt) => void;
}

export const VoiceLabConsentModals: React.FC<VoiceLabConsentModalsProps> = ({
  showEdgeCloudModal,
  onCloseEdgeCloud,
  onConfirmEdgeCloud,
  sidecarLicensePrompt,
  onCloseSidecarLicense,
  onConfirmSidecarLicense,
}) => (
  <>
    <ConsentModal
      open={showEdgeCloudModal}
      eyebrow="Cloud engine disclosure"
      title="Edge-TTS sends text to Microsoft"
      icon={<Globe className="w-4 h-4" />}
      confirmLabel="I understand, synthesize"
      checkboxLabel="I understand that Edge-TTS sends my text over the internet to the Microsoft Edge online speech relay and is not an offline or private local engine."
      onClose={onCloseEdgeCloud}
      onConfirm={onConfirmEdgeCloud}
      testId="edge-tts-cloud-modal"
    >
      <div className="space-y-2.5">
        <p>
          The selected voice uses the{' '}
          <span className="font-semibold text-content">Microsoft Edge Cloud Relay</span>,
          not a local model. VoxForge streams the requested text to Microsoft's online
          neural speech service and receives synthesized audio back.
        </p>
        <ul className="rounded-md bg-well border border-line p-2.5 space-y-1.5 text-2xs">
          <li>• Text leaves this device; do not send confidential or regulated content.</li>
          <li>• Requires an active internet connection and is unavailable offline.</li>
          <li>• Use is subject to Microsoft's applicable service terms and availability.</li>
          <li>• Choose a local engine such as Piper or Kokoro for offline, private synthesis.</li>
        </ul>
        <p>
          Your acknowledgment is stored locally in this browser so you are not prompted on
          every render. Clear site data to show this warning again.
        </p>
        <a
          href="https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support?tabs=tts"
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => {
            if (isTauriRuntime()) {
              event.preventDefault();
              void openExternalUrl(
                'https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support?tabs=tts'
              );
            }
          }}
          className="inline-flex items-center gap-1.5 text-content underline underline-offset-2 hover:text-caution"
        >
          <ExternalLink className="w-3 h-3" />
          <span>Microsoft neural voice documentation</span>
        </a>
      </div>
    </ConsentModal>

    <ConsentModal
      open={sidecarLicensePrompt !== null}
      eyebrow="License acknowledgment required"
      title={
        sidecarLicensePrompt
          ? `Start ${sidecarLicensePrompt.name} sidecar?`
          : 'Start sidecar?'
      }
      icon={<AlertTriangle className="w-4 h-4" />}
      confirmLabel="Acknowledge & start sidecar"
      checkboxLabel="I have reviewed the upstream license terms and understand these weights may be non-commercial or governed by unverified terms."
      onClose={onCloseSidecarLicense}
      onConfirm={() => {
        if (sidecarLicensePrompt) {
          onConfirmSidecarLicense(sidecarLicensePrompt);
        }
      }}
      testId="sidecar-license-modal"
    >
      {sidecarLicensePrompt && (
        <div className="space-y-2.5">
          <p>
            <span className="font-semibold text-content">{sidecarLicensePrompt.name}</span> has
            restricted or unverified terms: {sidecarLicensePrompt.license}.
          </p>
          <p>
            VoxForge does not bundle these weights. Starting the sidecar may download them from
            upstream under those terms.
          </p>
          <a
            href={sidecarLicensePrompt.licenseUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (isTauriRuntime()) {
                event.preventDefault();
                void openExternalUrl(sidecarLicensePrompt.licenseUrl);
              }
            }}
            className="inline-flex items-center gap-1.5 text-content underline underline-offset-2 hover:text-caution"
          >
            <ExternalLink className="w-3 h-3" />
            <span>Read upstream license terms</span>
          </a>
        </div>
      )}
    </ConsentModal>
  </>
);
