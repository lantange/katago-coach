import { execFile, spawn } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ColabEnvCheckResult {
  cliInstalled: boolean;
  cliPath: string | null;
  authorized: boolean;
  sessionActive: boolean;
  ready: boolean;
  message: string;
}

export interface ColabTunnelHealth {
  healthy: boolean;
  model?: string;
  hasHumanModel?: boolean;
  humanModel?: string | null;
  error?: string;
}

export interface ColabDeployResult {
  tunnelUrl: string;
  output: string;
}

export async function checkColabEnvironment(sessionName = 'katago-gpu'): Promise<ColabEnvCheckResult> {
  let cliPath: string | null = null;
  try {
    const { stdout } = await execFileAsync('which', ['colab'], { timeout: 5_000 });
    cliPath = stdout.trim() || null;
  } catch {
    cliPath = null;
  }

  if (!cliPath) {
    return {
      cliInstalled: false,
      cliPath: null,
      authorized: false,
      sessionActive: false,
      ready: false,
      message: '未检测到 colab CLI。请先在服务器终端执行：pip install google-colab-cli'
    };
  }

  try {
    const { stdout } = await execFileAsync(cliPath, ['sessions'], {
      timeout: 15_000,
      env: { ...process.env }
    });
    const sessionActive = stdout.includes(sessionName);
    return {
      cliInstalled: true,
      cliPath,
      authorized: true,
      sessionActive,
      ready: true,
      message: sessionActive
        ? `环境已满足，检测到已有运行中的 Colab 会话（${sessionName}），可直接部署/连接。`
        : '环境已满足（colab CLI 已安装且已授权），可以开始部署 Colab GPU 后端。'
    };
  } catch (err: unknown) {
    const detail =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '').trim()
        : err instanceof Error
          ? err.message
          : String(err);
    const shortDetail = detail ? detail.split('\n').slice(-2).join(' ') : '';
    return {
      cliInstalled: true,
      cliPath,
      authorized: false,
      sessionActive: false,
      ready: false,
      message: `colab CLI 尚未完成 Google 账号授权。请先在服务器终端运行 \`colab sessions\` 完成登录授权。${shortDetail ? `（${shortDetail}）` : ''}`
    };
  }
}

export async function checkColabTunnelHealth(remoteUrl: string): Promise<ColabTunnelHealth> {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { healthy: false, error: '未配置 Tunnel 地址' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const res = await fetch(`${trimmed}/health`, { signal: controller.signal });
    if (!res.ok) {
      return { healthy: false, error: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      status?: string;
      model?: string;
      has_human_model?: boolean;
      human_model?: string | null;
    };
    return {
      healthy: json.status === 'ok',
      model: json.model,
      hasHumanModel: Boolean(json.has_human_model),
      humanModel: json.human_model ?? null
    };
  } catch (err: unknown) {
    return {
      healthy: false,
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function deployColabKataGo(
  workspaceRoot: string,
  sessionName = 'katago-gpu'
): Promise<ColabDeployResult> {
  const scriptPath = path.resolve(workspaceRoot, 'scripts/setup-katago-colab.py');
  await access(scriptPath);
  const { stdout, stderr } = await execFileAsync(
    'python3',
    [scriptPath, '--session', sessionName],
    {
      cwd: workspaceRoot,
      timeout: 240_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env }
    }
  );
  const combined = `${stdout}\n${stderr}`;
  const match = combined.match(/TUNNEL_URL=(https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com)/);
  if (!match) {
    throw new Error(`部署脚本未返回有效的 Tunnel URL：\n${combined.slice(-600)}`);
  }
  return {
    tunnelUrl: match[1],
    output: combined
  };
}

export async function getColabSessionUrl(sessionName = 'katago-gpu'): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('colab', ['url', '-s', sessionName], {
      timeout: 10_000,
      env: { ...process.env }
    });
    const match = stdout.match(/https:\/\/colab\.research\.google\.com\/\S+/);
    return match ? match[0] : null;
  } catch {
    return null;
  }
}

export async function stopColabSession(
  sessionName = 'katago-gpu'
): Promise<{ stopped: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('colab', ['stop', '-s', sessionName], {
      timeout: 30_000,
      env: { ...process.env }
    });
    const output = `${stdout}\n${stderr}`.trim();
    return { stopped: true, output };
  } catch (err: unknown) {
    const detail =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '').trim()
        : err instanceof Error
          ? err.message
          : String(err);
    // Treat "session not found / no active session" as already stopped
    if (/not found|no active|no session|does not exist/i.test(detail)) {
      return { stopped: true, output: detail };
    }
    throw new Error(detail || '释放 Colab 实例失败');
  }
}

export async function pingColabKeepalive(sessionName = 'katago-gpu'): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawn('colab', ['exec', '-s', sessionName], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env }
    });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(false);
    }, 25_000);

    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));

    child.stdin.write(
      'import urllib.request; print(urllib.request.urlopen("http://127.0.0.1:8765/health", timeout=5).read().decode())\n'
    );
    child.stdin.end();
  });
}

export async function fileExists(targetPath: string): Promise<boolean> {
  if (!targetPath || !targetPath.trim()) return false;
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function persistKatagoConfig(
  configPath: string,
  workspaceRoot: string,
  patch: Partial<{
    mode: 'mock' | 'real' | 'colab';
    binaryPath: string;
    mainModelPath: string;
    humanModelPath: string;
    configPath: string;
    remoteUrl: string;
  }>
): Promise<void> {
  let rawObj: Record<string, unknown>;
  try {
    const content = await readFile(configPath, 'utf8');
    rawObj = JSON.parse(content) as Record<string, unknown>;
  } catch {
    try {
      const examplePath = path.resolve(workspaceRoot, 'config/coach.config.example.json');
      const content = await readFile(examplePath, 'utf8');
      rawObj = JSON.parse(content) as Record<string, unknown>;
    } catch {
      rawObj = {};
    }
  }

  const existingKatago =
    typeof rawObj.katago === 'object' && rawObj.katago !== null
      ? (rawObj.katago as Record<string, unknown>)
      : {};

  rawObj.katago = {
    ...existingKatago,
    ...patch
  };

  await writeFile(configPath, `${JSON.stringify(rawObj, null, 2)}\n`, 'utf8');
}
