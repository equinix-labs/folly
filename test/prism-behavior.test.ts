// These tests record how Prism behaves. The Folly design relies on this behavior
// (see "Validation behavior" in README.md and DEVELOPMENT.md).
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPrism, defaultPrismConfig, loadOperations, validateResponse } from '../src/prism.js';
import type { IHttpOperation, IHttpRequest } from '../src/prism.js';

const FABRIC = 'specs/fabricv4.yaml';
const TOKEN = 'specs/accesstokenv1.yaml';
// The specs come from the API catalog. Until `folly sync` exists, copy them into specs/ by hand.
const haveSpecs = existsSync(FABRIC) && existsSync(TOKEN);

const routerId = '201b7346-a9eb-42fe-ae7a-08148c71928d';
const bearer = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
const validCreate = {
  type: 'XF_ROUTER',
  name: 'test-router',
  location: { metroCode: 'AM' },
  package: { code: 'LAB' },
  project: { projectId: '44f4c4f8-2f39-494e-838c-d8e640591be5' },
  notifications: [{ type: 'ALL', emails: ['test@example.com'] }],
};

describe.skipIf(!haveSpecs)('Prism on the Fabric and access token specs', () => {
  const prism = createPrism();
  let fabric: IHttpOperation[];
  let token: IHttpOperation[];

  beforeAll(async () => {
    fabric = await loadOperations(FABRIC);
    token = await loadOperations(TOKEN);
  });

  const get = (path: string, headers: IHttpRequest['headers'] = bearer): IHttpRequest => ({
    method: 'get',
    url: { path },
    headers,
  });

  it('loads the specs', () => {
    expect(fabric.length).toBeGreaterThan(200);
    expect(token).toHaveLength(2);
  });

  describe('invalid requests', () => {
    it('returns the documented 400 when the operation documents one, with no violation in the output', async () => {
      const r = await prism.request(fabric, {
        method: 'post',
        url: { path: '/fabric/v4/routers' },
        headers: bearer,
        body: { type: 'XF_ROUTER', name: 'x' },
      });
      expect(r.ok && r.response.statusCode).toBe(400);
      // The body is a static example from the spec. The real violations are in validations.input.
      expect(r.ok && r.validations.input.map((v) => v.code)).toContain('required');
    });

    it('returns the documented 400 for an invalid enum value', async () => {
      const r = await prism.request(fabric, {
        method: 'post',
        url: { path: '/fabric/v4/routers' },
        headers: bearer,
        body: { ...validCreate, package: { code: 'NOPE' } },
      });
      expect(r.ok && r.response.statusCode).toBe(400);
      expect(r.ok && r.validations.input[0]?.code).toBe('enum');
    });

    it('generates a 422 when the operation documents neither 422 nor 400', async () => {
      const r = await prism.request(fabric, get('/fabric/v4/routers/not-a-uuid'));
      expect(r).toMatchObject({ ok: false, error: { status: 422 } });
      expect(!r.ok && r.error.name).toContain('UNPROCESSABLE_ENTITY');
    });

    it('returns 404 for an unknown path', async () => {
      const r = await prism.request(fabric, get('/fabric/v4/nothing-here'));
      expect(r).toMatchObject({ ok: false, error: { status: 404 } });
      expect(!r.ok && r.error.name).toContain('NO_PATH_MATCHED_ERROR');
    });

    it('returns 400 for a body that is not an object', async () => {
      const r = await prism.request(fabric, {
        method: 'post',
        url: { path: '/fabric/v4/routers' },
        headers: { authorization: 'Bearer test-token', 'content-type': 'text/plain' },
        body: 'hello',
      });
      expect(r.ok && r.response.statusCode).toBe(400);
    });

    it('returns the documented 400 for a token request without client_secret', async () => {
      const r = await prism.request(token, {
        method: 'post',
        url: { path: '/oauth2/v1/token' },
        headers: { 'content-type': 'application/json' },
        body: { grant_type: 'client_credentials', client_id: 'id' },
      });
      expect(r.ok && r.response.statusCode).toBe(400);
    });
  });

  describe('valid requests', () => {
    it('mocks createCloudRouter with the spec example', async () => {
      const r = await prism.request(fabric, {
        method: 'post',
        url: { path: '/fabric/v4/routers' },
        headers: bearer,
        body: validCreate,
      });
      expect(r.ok && r.response.statusCode).toBe(200);
      expect(r.ok && r.validations).toEqual({ input: [], output: [] });
      expect(r.ok && (r.response.body as { state: string }).state).toBe('PROVISIONED');
    });

    it('mocks deleteCloudRouterByUuid with 204', async () => {
      const r = await prism.request(fabric, {
        method: 'delete',
        url: { path: `/fabric/v4/routers/${routerId}` },
        headers: bearer,
      });
      expect(r.ok && r.response.statusCode).toBe(204);
    });

    it('mocks the token endpoint', async () => {
      const r = await prism.request(token, {
        method: 'post',
        url: { path: '/oauth2/v1/token' },
        headers: { 'content-type': 'application/json' },
        body: { grant_type: 'client_credentials', client_id: 'id', client_secret: 'secret' },
      });
      expect(r.ok && r.response.statusCode).toBe(200);
      expect(r.ok && r.response.body).toHaveProperty('access_token');
    });

    it('selects a documented status code with config.mock.code', async () => {
      const r = await prism.request(fabric, get(`/fabric/v4/routers/${routerId}`), {
        ...defaultPrismConfig,
        mock: { dynamic: false, code: 404 },
      });
      expect(r.ok && r.response.statusCode).toBe(404);
    });
  });

  describe('security check', () => {
    const status = async (headers: IHttpRequest['headers']) => {
      const r = await prism.request(fabric, get(`/fabric/v4/routers/${routerId}`, headers));
      return r.ok ? r.response.statusCode : r.error.status;
    };

    it('accepts any non-empty bearer token', async () => {
      expect(await status({ authorization: 'Bearer anything' })).toBe(200);
    });

    it.each([
      ['an empty bearer token', { authorization: 'Bearer ' }],
      ['the Basic scheme', { authorization: 'Basic abc' }],
      ['no Authorization header', {}],
    ])('returns the documented 401 for %s', async (_label, headers) => {
      expect(await status(headers)).toBe(401);
    });
  });

  describe('validateResponse on a response that Folly builds', () => {
    const operation = () => {
      const op = fabric.find((o) => o.path === '/fabric/v4/routers/{routerId}' && o.method === 'get');
      if (!op) throw new Error('getCloudRouterByUuid not found');
      return op;
    };
    const body = {
      href: `https://api.equinix.com/fabric/v4/routers/${routerId}`,
      uuid: routerId,
      type: 'XF_ROUTER',
      name: 'test-router',
      state: 'PROVISIONING',
    };
    const json = { 'content-type': 'application/json' };

    it('accepts a patched state', () => {
      expect(validateResponse(operation(), { statusCode: 200, headers: json, body })).toEqual([]);
    });

    it('reports a state outside the enum', () => {
      const v = validateResponse(operation(), { statusCode: 200, headers: json, body: { ...body, state: 'BOGUS' } });
      expect(v[0]?.code).toBe('enum');
    });

    it('reports a uuid with the wrong format', () => {
      const v = validateResponse(operation(), { statusCode: 200, headers: json, body: { ...body, uuid: 'abc' } });
      expect(v[0]?.code).toBe('format');
    });

    it('reports an undocumented status code', () => {
      const v = validateResponse(operation(), { statusCode: 418, headers: json, body });
      expect(v[0]?.message).toContain('Unable to match the returned status code');
    });

    it('reports a wrong media type', () => {
      const v = validateResponse(operation(), { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'x' });
      expect(v.map((d) => d.message).join(' ')).toContain('media type');
    });
  });
});
