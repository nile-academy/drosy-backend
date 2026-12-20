import { useMemo, useState } from 'react';
import Editor from '@monaco-editor/react';
import Ajv from 'ajv';

import configSchema from '../../schemas/config-v1.json';
import { createApiClient, type ConfigChannel, type ConfigPlatform } from '../../lib/api-client';

const ajv = new Ajv({ allErrors: true, strict: false });
const validateConfig = ajv.compile(configSchema);

const defaultPayload = {
  schemaVersion: 1,
  configVersion: '2026.04.17.1',
  environment: 'development',
  platform: 'android',
  channel: 'stable',
  minimumSupported: {
    version: '1.4.0',
  },
  upgradePolicy: {
    mode: 'soft',
    targetVersion: '1.4.0',
  },
  features: {
    accounts: true,
    subscriptions: true,
    cloudGoogle: true,
    cloudMicrosoft: true,
    cloudDropbox: true,
    remoteAnnouncements: false,
  },
  auth: {
    providers: ['google', 'microsoft', 'apple'],
    guestMode: {
      enabled: true,
      policy: 'unrestricted-development',
      plannedRestriction: true,
    },
  },
  plans: [
    {
      code: 'free',
      displayName: 'Free',
      limits: {
        cloudAccounts: 0,
        maxDevices: 1,
      },
    },
  ],
  urls: {
    support: 'https://drosy.app/support',
    privacy: 'https://drosy.app/privacy',
    terms: 'https://drosy.app/terms',
  },
  maintenance: {
    enabled: false,
    message: null,
    allowedVersions: [],
  },
};

export default function ConfigEditor() {
  const api = useMemo(() => createApiClient(), []);
  const [environment, setEnvironment] = useState('development');
  const [schemaVersion, setSchemaVersion] = useState(1);
  const [platform, setPlatform] = useState<ConfigPlatform>('android');
  const [channel, setChannel] = useState<ConfigChannel>('stable');
  const [configVersion, setConfigVersion] = useState('2026.04.17.1');
  const [payloadText, setPayloadText] = useState(JSON.stringify(defaultPayload, null, 2));
  const [draftId, setDraftId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  function parsePayload() {
    const parsed = JSON.parse(payloadText) as Record<string, unknown>;
    parsed.schemaVersion = schemaVersion;
    parsed.configVersion = configVersion;
    parsed.environment = environment;
    parsed.platform = platform;
    parsed.channel = channel;
    return parsed;
  }

  function runValidation() {
    try {
      const parsed = parsePayload();
      const valid = validateConfig(parsed);

      if (valid) {
        setErrors([]);
        setStatus('Payload is valid against config-v1.json.');
        return parsed;
      }

      setStatus(null);
      setErrors(
        (validateConfig.errors ?? []).map((error) => {
          const path = error.instancePath || '/';
          return `${path} ${error.message ?? 'is invalid'}`.trim();
        }),
      );
      return null;
    } catch (error) {
      setStatus(null);
      setErrors([error instanceof Error ? error.message : 'Payload is not valid JSON.']);
      return null;
    }
  }

  async function saveDraft() {
    const payloadJson = runValidation();

    if (!payloadJson) {
      return;
    }

    setBusy(true);
    setStatus(null);

    try {
      const response = await api.createConfigDraft({
        environment,
        schemaVersion,
        platform,
        channel,
        configVersion,
        payloadJson,
      });

      setDraftId(response.document.id);
      setErrors([]);
      setStatus(`Draft saved as ${response.document.id}.`);
    } catch (error) {
      setErrors([error instanceof Error ? error.message : 'Draft creation failed.']);
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft() {
    if (!draftId) {
      setErrors(['Save a draft before publishing.']);
      return;
    }

    if (!window.confirm('Publish this config draft?')) {
      return;
    }

    setBusy(true);
    setStatus(null);

    try {
      const response = await api.publishConfig(draftId);
      setErrors([]);
      setStatus(`Published ${response.document.configVersion} to ${response.document.channel}.`);
    } catch (error) {
      setErrors([error instanceof Error ? error.message : 'Publish failed.']);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section style={{ display: 'grid', gap: '16px' }}>
      <div style={{ display: 'grid', gap: '12px', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
        <label>
          Environment
          <input value={environment} onChange={(event) => setEnvironment(event.target.value)} style={{ width: '100%' }} />
        </label>
        <label>
          Schema version
          <input
            type="number"
            min={1}
            value={schemaVersion}
            onChange={(event) => setSchemaVersion(Number(event.target.value))}
            style={{ width: '100%' }}
          />
        </label>
        <label>
          Platform
          <select value={platform} onChange={(event) => setPlatform(event.target.value as ConfigPlatform)} style={{ width: '100%' }}>
            <option value="android">android</option>
            <option value="ios">ios</option>
            <option value="windows">windows</option>
            <option value="macos">macos</option>
            <option value="linux">linux</option>
            <option value="web">web</option>
          </select>
        </label>
        <label>
          Channel
          <select value={channel} onChange={(event) => setChannel(event.target.value as ConfigChannel)} style={{ width: '100%' }}>
            <option value="stable">stable</option>
            <option value="beta">beta</option>
            <option value="internal">internal</option>
          </select>
        </label>
        <label>
          Config version
          <input value={configVersion} onChange={(event) => setConfigVersion(event.target.value)} style={{ width: '100%' }} />
        </label>
      </div>

      <Editor
        height="480px"
        defaultLanguage="json"
        theme="vs-light"
        value={payloadText}
        onChange={(value) => setPayloadText(value ?? '{}')}
        options={{ minimap: { enabled: false }, fontSize: 13 }}
      />

      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
        <button type="button" onClick={runValidation} disabled={busy}>
          Validate
        </button>
        <button type="button" onClick={saveDraft} disabled={busy}>
          Save Draft
        </button>
        <button type="button" onClick={publishDraft} disabled={busy || !draftId}>
          Publish
        </button>
      </div>

      {status ? <p style={{ margin: 0, color: '#0f766e' }}>{status}</p> : null}
      {errors.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: '20px', color: '#b91c1c' }}>
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}