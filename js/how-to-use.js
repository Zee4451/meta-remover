/**
 * GhostMeta AI — How To Use & Setup Guide Interactive Logic
 * Features:
 * - Dynamic Variable Replacer (updates all commands in real-time)
 * - Interactive Tabs with Deep-Linking & History
 * - Step-by-Step Progress Tracker with LocalStorage Persistence
 * - 1-Click Copy on all code snippets
 * - Live API /health Tester & Ping Monitor
 * - n8n Workflow JSON Generator & 1-Click Clipboard Exporter
 */

// Default configuration parameters
const config = {
  host: 'localhost',
  port: '4100',
  apiKey: '',
  mode: 'lossless'
};

// Storage keys
const STORAGE_CONFIG_KEY = 'ghostmeta_guide_config';
const STORAGE_PROGRESS_KEY = 'ghostmeta_guide_progress';

// ─── Initialize ─────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  loadSavedConfig();
  initTabs();
  initConfigListeners();
  initChecklist();
  initCopyButtons();
  initHealthTester();
  renderAllCodeBlocks();
});

// ─── Theme Management ───────────────────────────────────────────────────────
function initTheme() {
  const saved = localStorage.getItem('ghostmeta-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
  updateThemeIcons(saved);

  const toggleBtn = document.getElementById('guideThemeToggleBtn');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('ghostmeta-theme', next);
      updateThemeIcons(next);
    });
  }
}

function updateThemeIcons(theme) {
  const darkIcon = document.getElementById('themeIconDark');
  const lightIcon = document.getElementById('themeIconLight');
  if (darkIcon && lightIcon) {
    if (theme === 'light') {
      darkIcon.style.display = 'none';
      lightIcon.style.display = 'block';
    } else {
      darkIcon.style.display = 'block';
      lightIcon.style.display = 'none';
    }
  }
}

// ─── Config Persistence & Binding ──────────────────────────────────────────
function loadSavedConfig() {
  try {
    const saved = localStorage.getItem(STORAGE_CONFIG_KEY);
    if (saved) {
      Object.assign(config, JSON.parse(saved));
    }
  } catch {}

  const hostInput = document.getElementById('cfgHost');
  const portInput = document.getElementById('cfgPort');
  const keyInput = document.getElementById('cfgKey');
  const modeSelect = document.getElementById('cfgMode');

  if (hostInput) hostInput.value = config.host;
  if (portInput) portInput.value = config.port;
  if (keyInput) keyInput.value = config.apiKey;
  if (modeSelect) modeSelect.value = config.mode;
}

function saveConfig() {
  try {
    localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(config));
  } catch {}
}

function initConfigListeners() {
  const hostInput = document.getElementById('cfgHost');
  const portInput = document.getElementById('cfgPort');
  const keyInput = document.getElementById('cfgKey');
  const modeSelect = document.getElementById('cfgMode');

  const onUpdate = () => {
    config.host = (hostInput?.value.trim()) || 'localhost';
    config.port = (portInput?.value.trim()) || '4100';
    config.apiKey = (keyInput?.value.trim()) || '';
    config.mode = (modeSelect?.value) || 'lossless';
    saveConfig();
    renderAllCodeBlocks();

    // Also update health tester input if it's default
    const testerUrl = document.getElementById('testerUrl');
    if (testerUrl && (testerUrl.value.includes('localhost') || testerUrl.value.includes('4100'))) {
      testerUrl.value = getBaseUrl();
    }
  };

  [hostInput, portInput, keyInput].forEach(el => el?.addEventListener('input', onUpdate));
  modeSelect?.addEventListener('change', onUpdate);
}

function getBaseUrl() {
  const isSsl = config.host.startsWith('https://');
  const cleanHost = config.host.replace(/^https?:\/\//, '');
  const proto = isSsl ? 'https' : 'http';
  return (config.port === '80' || config.port === '443') 
    ? `${proto}://${cleanHost}`
    : `${proto}://${cleanHost}:${config.port}`;
}

// ─── Code Block Templates Generator ─────────────────────────────────────────
function renderAllCodeBlocks() {
  const baseUrl = getBaseUrl();
  const authHeaderCurl = config.apiKey ? ` -H "x-api-key: ${config.apiKey}"` : '';
  const authEnvDocker = config.apiKey ? ` \\\n  -e GHOSTMETA_API_KEY="${config.apiKey}"` : '';
  const authEnvCompose = config.apiKey ? `\n      - GHOSTMETA_API_KEY=${config.apiKey}` : '';
  const modeParam = config.mode === 'deep' ? '?mode=deep' : '';

  // 1. Docker Run Single Command
  setBlockText('codeDockerRun', 
`docker run -d \\
  --name ghostmeta-api \\
  --restart unless-stopped \\
  -p ${config.port}:4100${authEnvDocker} \\
  -e MAX_FILE_MB=500 \\
  ghcr.io/zee4451/meta-remover:latest`);

  // 2. Docker Build & Run (From Source)
  setBlockText('codeDockerBuild', 
`# Clone GhostMeta AI repository
git clone https://github.com/Zee4451/meta-remover.git
cd meta-remover

# Build Docker image
docker build -f api-worker/Dockerfile -t ghostmeta-api .

# Run container in background
docker run -d \\
  --name ghostmeta-api \\
  --restart unless-stopped \\
  -p ${config.port}:4100${authEnvDocker} \\
  ghostmeta-api`);

  // 3. Docker Compose with n8n Stack
  setBlockText('codeDockerCompose', 
`services:
  # GhostMeta AI Headless Metadata Stripper
  ghostmeta-api:
    image: ghostmeta-api
    build:
      context: .
      dockerfile: api-worker/Dockerfile
    restart: unless-stopped
    ports:
      - "${config.port}:4100"
    environment:
      - PORT=4100
      - MAX_FILE_MB=500${authEnvCompose}

  # Self-Hosted n8n Automation Engine
  n8n:
    image: docker.n8n.io/n8nio/n8n:latest
    restart: unless-stopped
    ports:
      - "5678:5678"
    environment:
      - N8N_HOST=0.0.0.0
      - N8N_PORT=5678
      - WEBHOOK_URL=http://${config.host}:5678/
    volumes:
      - n8n_data:/home/node/.n8n

volumes:
  n8n_data:`);

  // 4. Oracle Linux Firewall Rules
  setBlockText('codeOracleFirewall', 
`# Open port ${config.port} on Ubuntu / Debian (Oracle Cloud VM)
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport ${config.port} -j ACCEPT
sudo netfilter-persistent save

# Or if using UFW:
sudo ufw allow ${config.port}/tcp
sudo ufw reload`);

  // 5. Systemd Background Service (No Docker alternative)
  setBlockText('codeSystemdService', 
`[Unit]
Description=GhostMeta AI Headless Scrubber Worker
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/meta-remover/api-worker
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
Environment=PORT=${config.port}
Environment=MAX_FILE_MB=500${config.apiKey ? `\nEnvironment=GHOSTMETA_API_KEY=${config.apiKey}` : ''}

[Install]
WantedBy=multi-user.target`);

  // 6. Test Curl Lossless
  setBlockText('codeCurlLossless', 
`curl -X POST "${baseUrl}/api/scrub" \\${authHeaderCurl}
  -F "file=@your-image.png" \\
  -o "cleaned-image.png"`);

  // 7. Test Curl Deep Scrub
  setBlockText('codeCurlDeep', 
`curl -X POST "${baseUrl}/api/scrub?mode=deep" \\${authHeaderCurl}
  -F "file=@ai-generated-video.mp4" \\
  -o "deep-cleaned-video.mp4"`);

  // 7b. Test Curl Gemini Watermark Removal
  setBlockText('codeCurlGemini', 
`curl -X POST "${baseUrl}/api/scrub?watermark=gemini" \\${authHeaderCurl}
  -F "file=@gemini-sample.png" \\
  -o "gemini-clean.png"`);

  // 8. Python requests automation
  setBlockText('codePython', 
`import requests

url = "${baseUrl}/api/scrub${modeParam}"
headers = {${config.apiKey ? `\n    "x-api-key": "${config.apiKey}"\n` : ''}}
files = {
    "file": open("input_image.png", "rb")
}

response = requests.post(url, headers=headers, files=files)

if response.status_code == 200:
    with open("cleaned_image.png", "wb") as f:
        f.write(response.content)
    print("✅ Cleaned successfully! Saved to cleaned_image.png")
else:
    print(f"❌ Error {response.status_code}: {response.text}")`);

  // 9. Node.js fetch automation
  setBlockText('codeNodeJs', 
`import fs from 'node:fs';

const fileBuffer = fs.readFileSync('input_media.jpg');
const blob = new Blob([fileBuffer], { type: 'image/jpeg' });
const formData = new FormData();
formData.append('file', blob, 'input_media.jpg');

const res = await fetch('${baseUrl}/api/scrub${modeParam}', {
  method: 'POST',
  headers: {${config.apiKey ? `\n    'x-api-key': '${config.apiKey}'\n  ` : ''}},
  body: formData
});

if (res.ok) {
  const cleanBuffer = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync('cleaned_media.jpg', cleanBuffer);
  console.log('✅ Cleaned successfully! Saved to cleaned_media.jpg');
} else {
  console.error('❌ Failed:', await res.text());
}`);

  // 10. n8n HTTP Request Node Configuration summary
  setBlockText('codeN8nConfig', 
`Method:               POST
URL:                  ${baseUrl}/api/scrub${modeParam}
Authentication:       None (or Header Auth: x-api-key: ${config.apiKey || 'YOUR_KEY'})
Send Body:            Yes
Body Content Type:    Multipart/form-data
Body Parameters:
  - Name:             file
  - Value:            ={{ $binary.data }} (or select binary property)
Response Format:      File
Put Output File in:   data`);

  // 11. Generate n8n Workflow JSON
  updateN8nWorkflowJson();
}

function setBlockText(elementId, text) {
  const el = document.getElementById(elementId);
  if (el) el.textContent = text;
}

// ─── n8n Workflow JSON Generator ────────────────────────────────────────────
function updateN8nWorkflowJson() {
  const baseUrl = getBaseUrl();
  const modeParam = config.mode === 'deep' ? '?mode=deep' : '';
  const headers = config.apiKey ? [
    {
      "name": "x-api-key",
      "value": config.apiKey
    }
  ] : [];

  const workflow = {
    "name": "GhostMeta AI Auto-Scrubber",
    "nodes": [
      {
        "parameters": {},
        "id": "1",
        "name": "When clicking Execute Workflow",
        "type": "n8n-nodes-base.manualTrigger",
        "typeVersion": 1,
        "position": [240, 300]
      },
      {
        "parameters": {
          "method": "POST",
          "url": `${baseUrl}/api/scrub${modeParam}`,
          "sendHeaders": headers.length > 0,
          "headerParameters": {
            "parameters": headers
          },
          "sendBody": true,
          "contentType": "multipart-form-data",
          "bodyParameters": {
            "parameters": [
              {
                "parameterType": "formBinaryData",
                "name": "file",
                "inputDataFieldName": "data"
              }
            ]
          },
          "options": {
            "response": {
              "response": {
                "responseFormat": "file",
                "outputFieldName": "data"
              }
            }
          }
        },
        "id": "2",
        "name": "GhostMeta Scrub",
        "type": "n8n-nodes-base.httpRequest",
        "typeVersion": 4.2,
        "position": [460, 300]
      }
    ],
    "connections": {
      "When clicking Execute Workflow": {
        "main": [
          [
            {
              "node": "GhostMeta Scrub",
              "type": "main",
              "index": 0
            }
          ]
        ]
      }
    }
  };

  const jsonStr = JSON.stringify(workflow, null, 2);
  setBlockText('codeN8nJson', jsonStr);
}

// ─── Tabs Navigation & Deep Linking ─────────────────────────────────────────
function initTabs() {
  const tabBtns = document.querySelectorAll('.tab-btn');
  const tabContents = document.querySelectorAll('.tab-content');

  function activateTab(tabId) {
    tabBtns.forEach(btn => {
      const match = btn.getAttribute('data-tab') === tabId;
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-selected', match ? 'true' : 'false');
    });

    tabContents.forEach(content => {
      const match = content.id === tabId;
      content.classList.toggle('active', match);
    });

    // Update URL hash without jumping
    if (history.replaceState) {
      history.replaceState(null, null, `#${tabId}`);
    }
  }

  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.getAttribute('data-tab');
      if (tabId) activateTab(tabId);
    });
  });

  // Check URL hash on load
  const hash = window.location.hash.replace('#', '');
  if (hash && document.getElementById(hash)) {
    activateTab(hash);
  }
}

// ─── Checklist Tracker with LocalStorage ────────────────────────────────────
function initChecklist() {
  let savedChecks = {};
  try {
    savedChecks = JSON.parse(localStorage.getItem(STORAGE_PROGRESS_KEY) || '{}');
  } catch {}

  const checkboxes = document.querySelectorAll('.step-check input[type="checkbox"]');
  const fillEl = document.getElementById('progressFill');
  const percentEl = document.getElementById('progressPercent');

  function updateProgress() {
    const total = checkboxes.length;
    let checkedCount = 0;

    checkboxes.forEach(cb => {
      const card = cb.closest('.step-card');
      const stepId = cb.id;
      if (cb.checked) {
        checkedCount++;
        card?.classList.add('completed');
        savedChecks[stepId] = true;
      } else {
        card?.classList.remove('completed');
        delete savedChecks[stepId];
      }
    });

    const percent = total > 0 ? Math.round((checkedCount / total) * 100) : 0;
    if (fillEl) fillEl.style.width = `${percent}%`;
    if (percentEl) percentEl.textContent = `${percent}% (${checkedCount}/${total})`;

    try {
      localStorage.setItem(STORAGE_PROGRESS_KEY, JSON.stringify(savedChecks));
    } catch {}
  }

  checkboxes.forEach(cb => {
    if (savedChecks[cb.id]) {
      cb.checked = true;
      cb.closest('.step-card')?.classList.add('completed');
    }
    cb.addEventListener('change', updateProgress);
  });

  updateProgress();
}

// ─── 1-Click Copy with Animated Feedback ────────────────────────────────────
function initCopyButtons() {
  document.querySelectorAll('.btn-copy').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-target');
      const targetEl = document.getElementById(targetId);
      if (!targetEl) return;

      const text = targetEl.textContent || targetEl.value;
      try {
        await navigator.clipboard.writeText(text);
        const originalHtml = btn.innerHTML;
        btn.innerHTML = '<span>✓</span> Copied!';
        btn.classList.add('copied');
        setTimeout(() => {
          btn.innerHTML = originalHtml;
          btn.classList.remove('copied');
        }, 2000);
      } catch (err) {
        console.error('Clipboard copy failed:', err);
      }
    });
  });
}

// ─── Live API Health Tester ────────────────────────────────────────────────
function initHealthTester() {
  const pingBtn = document.getElementById('pingBtn');
  const testerUrl = document.getElementById('testerUrl');
  const testerKey = document.getElementById('testerKey');
  const resultBox = document.getElementById('testerResult');

  if (!pingBtn || !testerUrl || !resultBox) return;

  // Set default tester URL from config
  testerUrl.value = getBaseUrl();

  pingBtn.addEventListener('click', async () => {
    const rawUrl = testerUrl.value.trim().replace(/\/+$/, '');
    const healthUrl = `${rawUrl}/health`;
    const key = testerKey?.value.trim();

    pingBtn.disabled = true;
    pingBtn.innerHTML = '<span>⏳</span> Pinging...';
    resultBox.innerHTML = `Testing connection to: ${healthUrl}...`;

    const startTime = performance.now();
    try {
      const headers = {};
      if (key) headers['x-api-key'] = key;

      const res = await fetch(healthUrl, { headers, mode: 'cors' });
      const latency = Math.round(performance.now() - startTime);

      if (res.ok) {
        const data = await res.json();
        resultBox.innerHTML = 
`<span class="tester-status-badge status-online">● ONLINE (${latency}ms)</span>

HTTP ${res.status} OK
${JSON.stringify(data, null, 2)}`;
      } else {
        resultBox.innerHTML = 
`<span class="tester-status-badge status-offline">● ERROR (${res.status})</span>

Server reachable but responded with HTTP ${res.status}:
${await res.text()}`;
      }
    } catch (err) {
      const latency = Math.round(performance.now() - startTime);
      resultBox.innerHTML = 
`<span class="tester-status-badge status-offline">● UNREACHABLE (${latency}ms)</span>

Could not connect to ${healthUrl}.
Possible reasons:
1. Server is not running or port ${config.port} is blocked.
2. If testing a remote server from browser, ensure CORS is allowed or check firewall.
Error details: ${err.message}`;
    } finally {
      pingBtn.disabled = false;
      pingBtn.innerHTML = '<span>⚡</span> Ping /health';
    }
  });
}
