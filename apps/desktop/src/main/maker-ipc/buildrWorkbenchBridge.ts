import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import path from 'node:path';
import { app } from 'electron';
import type { PrFollowStatus } from '../../shared/prFollowStatus.js';
import { workbenchTaskReferenceFromHref } from '../../shared/buildrWorkbenchReference.js';

const pathPrefix = '/buildr-workbench/v1/';
const bodyLimit = 8192;
const targetPattern = /^[A-Za-z0-9_.-]{1,256}$/;

export type WorkbenchSessionTarget = { sessionId: string; deviceId?: string };
type WorkbenchBuddy = { id: string; title: string };
type WorkbenchDraftReference = { title: string; reference: string; href: string };
export type WorkbenchTaskDraft = WorkbenchDraftReference & {
  registeredFrom?: WorkbenchSessionTarget;
  buddyId?: string;
};

export type WorkbenchTaskDraftResult =
  | { draftReady: true }
  | { requiresBuddySelection: true; buddies: WorkbenchBuddy[] };
export type WorkbenchPullRequest = { url: string; followUpStatus: PrFollowStatus };

export interface BuildrWorkbenchHost {
  listBuddies(): Promise<WorkbenchBuddy[]>;
  openSession(sessionId: string, deviceId?: string): Promise<void>;
  describeSessions(targets: WorkbenchSessionTarget[], titleOnly?: boolean): Promise<Array<WorkbenchSessionTarget & {
    available: boolean; title?: string; workspaceName: string | null; pullRequests?: WorkbenchPullRequest[];
  }>>;
  appendReference(buddyId: string, title: string, reference: string, href: string): Promise<void>;
  appendTaskReference(input: WorkbenchTaskDraft): Promise<WorkbenchTaskDraftResult>;
}

function closeJson(body: unknown, keys: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => !keys.includes(key))) throw new Error('INVALID_PARAMS');
  return body as Record<string, unknown>;
}

function sessionTarget(input: unknown): WorkbenchSessionTarget {
  const { sessionId, deviceId } = closeJson(input, ['sessionId', 'deviceId']);
  if (typeof sessionId !== 'string' || !targetPattern.test(sessionId) ||
    (deviceId !== undefined && (typeof deviceId !== 'string' || !targetPattern.test(deviceId)))) throw new Error('INVALID_PARAMS');
  return { sessionId, ...(typeof deviceId === 'string' ? { deviceId } : {}) };
}

async function readBody(request: IncomingMessage) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('INVALID_PARAMS');
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const value of request) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    length += bytes.length;
    if (length > bodyLimit) throw new Error('INVALID_PARAMS');
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new Error('INVALID_PARAMS'); }
}

const expectedErrors = new Set(['INVALID_PARAMS', 'TARGET_UNAVAILABLE', 'REMOTE_UNAVAILABLE', 'PERMISSION_DENIED',
  'WORKBENCH_REGISTRAR_CHANGED', 'HOST_NOT_READY', 'MCP_APP_DRAFT_UNAVAILABLE', 'MCP_APP_ACTION_CANCELLED', 'MCP_APP_ACTION_TIMEOUT']);


function draftReference(input: Record<string, unknown>): WorkbenchDraftReference {
  const { title, reference, href } = input;
  if (typeof title !== 'string' || !title.trim() || title.length > 160 || /[\u0000-\u001f\u007f]/u.test(title)
    || typeof reference !== 'string' || typeof href !== 'string' || href.length > 1024
    || workbenchTaskReferenceFromHref(href) !== reference) throw new Error('INVALID_PARAMS');
  return { title, reference, href };
}

/** Choose only from recorded ownership or a user's explicit fallback selection. */
export async function appendWorkbenchTaskReference(input: WorkbenchTaskDraft, ports: {
  readRegistrar(target: WorkbenchSessionTarget): Promise<string | null>;
  historicalOwners(reference: string): Promise<string[]>;
  listBuddies(): Promise<WorkbenchBuddy[]>;
  appendReference(buddyId: string, title: string, reference: string, href: string): Promise<void>;
}): Promise<WorkbenchTaskDraftResult> {
  let owner: string | undefined;
  if (input.registeredFrom) {
    owner = (await ports.readRegistrar(input.registeredFrom)) ?? undefined;
    if (!owner) throw new Error('TARGET_UNAVAILABLE');
  } else {
    const owners = await ports.historicalOwners(input.reference);
    if (owners.length === 1) owner = owners[0];
  }
  if (owner && input.buddyId && input.buddyId !== owner) throw new Error('WORKBENCH_REGISTRAR_CHANGED');
  const recipient = owner ?? input.buddyId;
  if (!recipient) return { requiresBuddySelection: true, buddies: await ports.listBuddies() };
  await ports.appendReference(recipient, input.title, input.reference, input.href);
  return { draftReady: true };
}


async function applyAction(host: BuildrWorkbenchHost, request: IncomingMessage) {
  if (request.url === pathPrefix + 'buddies' && request.method === 'GET') {
    return { buddies: await host.listBuddies() };
  }
  if (request.method !== 'POST') throw new Error('INVALID_PARAMS');
  if (request.url === pathPrefix + 'open') {
    const { sessionId, deviceId } = sessionTarget(await readBody(request));
    await host.openSession(sessionId, deviceId);
    return { navigationRequested: true };
  }
  if (request.url === pathPrefix + 'sessions') {
    const { targets, titleOnly } = closeJson(await readBody(request), ['targets', 'titleOnly']);
    if (!Array.isArray(targets) || targets.length > 12 || (titleOnly !== undefined && titleOnly !== true)) {
      throw new Error('INVALID_PARAMS');
    }
    return { sessions: await host.describeSessions(targets.map(sessionTarget), titleOnly) };
  }
  if (request.url === pathPrefix + 'draft') {
    const value = closeJson(await readBody(request), ['buddyId', 'title', 'reference', 'href']);
    const { buddyId } = value;
    if (typeof buddyId !== 'string' || !targetPattern.test(buddyId)) throw new Error('INVALID_PARAMS');
    const { title, reference, href } = draftReference(value);
    await host.appendReference(buddyId, title, reference, href);
    return { draftReady: true };
  }
  if (request.url === pathPrefix + 'task-draft') {
    const value = closeJson(await readBody(request), ['registeredFrom', 'buddyId', 'title', 'reference', 'href']);
    const { buddyId, registeredFrom } = value;
    if (buddyId !== undefined && (typeof buddyId !== 'string' || !targetPattern.test(buddyId))) throw new Error('INVALID_PARAMS');
    return host.appendTaskReference({
      ...draftReference(value), buddyId,
      ...(registeredFrom === undefined ? {} : { registeredFrom: sessionTarget(registeredFrom) }),
    });
  }
  throw new Error('INVALID_PARAMS');
}

/** Opt-in development pairing. The private descriptor stays in this profile's local directory. */
export function startBuildrWorkbenchBridge(host: BuildrWorkbenchHost) {
  if (app.isPackaged || process.env.XDT_ISOLATED !== '1') return;
  const personalDev = process.platform === 'darwin' && process.env.CINDY_PERSONAL_LAUNCH_SERVICES === '1';
  if (process.env.CINDY_BUILDR_WORKBENCH !== '1'
    && !(personalDev && process.env.CINDY_BUILDR_WORKBENCH_PERSONAL_DEV === '1')) return;
  const descriptor = path.join(app.getPath('userData'), 'buildr-workbench-bridge.json');
  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from('Bearer ' + token);
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.origin !== undefined
      || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      response.writeHead(403).end('{"error":"PERMISSION_DENIED"}');
      return;
    }
    try {
      const result = await applyAction(host, request);
      response.writeHead(200).end(JSON.stringify(result));
    } catch (error) {
      const code = error instanceof Error && expectedErrors.has(error.message) ? error.message : 'HOST_NOT_READY';
      response.writeHead(code === 'INVALID_PARAMS' ? 400 : code === 'PERMISSION_DENIED' ? 403 : 409)
        .end(JSON.stringify({ error: code }));
    }
  });
  server.requestTimeout = 8000;
  server.headersTimeout = 8000;
  server.once('error', () => console.warn('[Buildr Workbench] Local pairing unavailable'));
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const temporary = descriptor + '.' + process.pid + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, port: address.port, pid: process.pid, token, taskDraft: true }), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, descriptor);
    } catch {
      try { unlinkSync(temporary); } catch { /* This launch did not leave a temporary file. */ }
      server.close();
      console.warn('[Buildr Workbench] Could not publish local pairing');
    }
  });
  app.once('will-quit', () => {
    server.close();
    try {
      if (JSON.parse(readFileSync(descriptor, 'utf8')).token === token) unlinkSync(descriptor);
    } catch { /* A missing or replaced descriptor is not ours to remove. */ }
  });
}
