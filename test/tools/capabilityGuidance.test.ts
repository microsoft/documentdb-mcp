import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ConnectionProfileConfig, ToolRole } from '../../src/config';

const originalEnv = { ...process.env };
const resource = { connection_profile: 'fixture-profile', db_name: 'fixture-db', collection_name: 'items' };
const sensitive = [
    'sentinel-token',
    'sentinel-principal',
    'sentinel-session',
    'sentinel-config-path',
    'sentinel-private-db',
    'sentinel-private-collection',
    'fixture-profile',
    'mongodb://sentinel-uri',
];
const tierNames: Record<ToolRole, string[]> = {
    read: [
        'aggregate',
        'count_documents',
        'explain_operation',
        'find_documents',
        'get_statistics',
        'list_databases',
        'list_indexes',
        'sample_documents',
    ],
    write: ['delete_documents', 'find_and_modify', 'insert_documents', 'update_documents'],
    management: ['create_index', 'current_ops', 'drop_collection', 'drop_database', 'drop_index', 'rename_collection'],
};
const deniedInputs: Record<string, Record<string, unknown>> = {
    insert_documents: { ...resource, documents: { x: 1 } },
    update_documents: {
        ...resource,
        filter: {},
        update: { $set: { x: 2 } },
        multi: true,
        confirm_full_collection_operation: true,
    },
    delete_documents: { ...resource, filter: {}, multi: true, confirm_full_collection_operation: true },
    find_and_modify: { ...resource, query: { x: 1 }, update: { $set: { x: 2 } } },
    create_index: { ...resource, keys: { x: 1 }, options: { name: 'x_1' } },
    drop_index: { ...resource, index_name: 'x_1', confirm_index_name: 'x_1' },
    drop_collection: { ...resource, confirm_collection_name: 'items' },
    rename_collection: { ...resource, new_collection_name: 'renamed' },
    drop_database: {
        connection_profile: resource.connection_profile,
        db_name: resource.db_name,
        confirm_db_name: resource.db_name,
    },
    current_ops: { connection_profile: resource.connection_profile, ops: { $ownOps: true } },
};
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    vi.resetModules();
});

async function setup(env: NodeJS.ProcessEnv = {}, profile: Partial<ConnectionProfileConfig> = {}) {
    vi.resetModules();
    process.env = {
        ...originalEnv,
        TRANSPORT: 'streamable-http',
        AUTH_REQUIRED: 'true',
        TRUST_LOCAL_STDIO: 'false',
        RATE_LIMIT_ENABLED: 'false',
        DEFAULT_CONNECTION_PROFILE: '',
        MCP_READ_ROLE_VALUES: 'reader',
        MCP_WRITE_ROLE_VALUES: 'writer',
        MCP_MANAGEMENT_ROLE_VALUES: 'manager',
        CONNECTION_PROFILES_FILE: '',
        CONNECTION_PROFILES: JSON.stringify({
            [resource.connection_profile]: {
                authMode: 'connectionString',
                uri: 'mongodb://sentinel-uri/?token=sentinel-token',
                allowedRoles: ['read', 'write', 'management'],
                allowedDatabases: [resource.db_name, 'sentinel-private-db'],
                allowedCollections: { [resource.db_name]: ['items', 'renamed', 'sentinel-private-collection'] },
                appName: 'sentinel-config-path',
                ...profile,
            },
        }),
        ...env,
    };
    // Exercise real secure defaults, not a harness that accidentally enables these flags.
    for (const key of [
        'ENABLE_READ_TOOLS',
        'ENABLE_WRITE_TOOLS',
        'ENABLE_MANAGEMENT_TOOLS',
        'ALLOW_AGGREGATE_WRITE_STAGES',
    ]) {
        if (!(key in env)) delete process.env[key];
    }

    const collection = {
        find: vi.fn(() => ({ toArray: async () => [{ x: 1 }] })),
        countDocuments: vi.fn(async () => 1),
        listIndexes: vi.fn(() => ({ toArray: async () => [{ name: '_id_' }] })),
        aggregate: vi.fn(() => ({ toArray: async () => [{ x: 1 }] })),
        insertOne: vi.fn(async () => ({ acknowledged: true, insertedId: 'one' })),
        insertMany: vi.fn(async () => ({ acknowledged: true, insertedIds: { 0: 'one' } })),
        updateOne: vi.fn(async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1 })),
        updateMany: vi.fn(async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1 })),
        deleteOne: vi.fn(async () => ({ acknowledged: true, deletedCount: 1 })),
        deleteMany: vi.fn(async () => ({ acknowledged: true, deletedCount: 1 })),
        findOneAndUpdate: vi.fn(async () => ({ value: { x: 1 } })),
        createIndex: vi.fn(async () => 'x_1'),
        dropIndex: vi.fn(async () => ({ ok: 1 })),
        rename: vi.fn(async () => undefined),
    };
    const database = {
        collection: vi.fn(() => collection),
        command: vi.fn(async () => ({ ok: 1 })),
        dropCollection: vi.fn(async () => true),
        dropDatabase: vi.fn(async () => true),
    };
    const db = vi.fn(() => database);
    const connect = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const MongoClient = vi.fn(function () {
        return { db, connect, close };
    });
    const getToken = vi.fn();
    vi.doMock('mongodb', () => ({ MongoClient, AuthMechanism: { MONGODB_OIDC: 'MONGODB-OIDC' } }));
    vi.doMock('@azure/identity', () => ({
        DefaultAzureCredential: vi.fn(function () {
            return { getToken };
        }),
    }));
    const audit = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const context = await import('../../src/context/documentdb');
    const withClient = vi.spyOn(context, 'withDocumentDBClient');
    const { config } = await import('../../src/config');
    const { allToolDefinitions, registerAllTools } = await import('../../src/tools');
    const handlers = allToolDefinitions.map((def) => vi.spyOn(def, 'handler'));
    const { runWithRequestContext } = await import('../../src/security/requestContext');
    const server = new McpServer({ name: 'capability-test', version: '1.0.0' });
    registerAllTools(server);
    const client = new Client({ name: 'capability-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => {
        await client.close();
        await server.close();
    });
    let roles = ['manager'];
    const onmessage = serverTransport.onmessage!;
    serverTransport.onmessage = (message, extra) => {
        runWithRequestContext(
            {
                transport: config.transport,
                sessionId: 'sentinel-session',
                principal: { sub: 'sentinel-principal', roles, groups: [], scopes: [] },
            },
            () => onmessage(message, extra),
        );
    };
    const call = (name: string, args: Record<string, unknown>, callerRoles = ['manager']) => {
        roles = callerRoles;
        return client.callTool({ name, arguments: args });
    };
    const noBackend = () => {
        for (const spy of [
            withClient,
            MongoClient,
            connect,
            db,
            getToken,
            ...handlers,
            ...Object.values(collection),
            ...Object.values(database),
        ])
            expect(spy).not.toHaveBeenCalled();
    };
    return {
        client,
        call,
        noBackend,
        collection,
        database,
        connect,
        close,
        withClient,
        config,
        allToolDefinitions,
        audit,
    };
}

function payload(result: any) {
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    return JSON.parse(result.content[0].text);
}

function globalDenial(result: any, tier: ToolRole) {
    expect(Object.keys(result).sort()).toEqual(['content', 'isError']);
    expect(result.isError).toBe(true);
    const body = payload(result);
    expect(Object.keys(body)).toEqual(['error']);
    expect(body.error).toContain(`${tier[0].toUpperCase()}${tier.slice(1)} tools are disabled by server-global policy`);
    expect(body.error).toContain(`ENABLE_${tier.toUpperCase()}_TOOLS`);
    expect(body.error).toContain('Ask the server operator whether this operation is authorized.');
    expect(body.error).toContain('Changing tool arguments or retrying cannot enable this tier.');
    expect(body.error).not.toMatch(
        /set\s+ENABLE_|=true|direct.driver|switch.*credential|\bdisable\s+(?:authentication|auth)\b/i,
    );
    for (const value of sensitive) expect(body.error).not.toContain(value);
}

describe('capability guidance over the real SDK in-memory transport', () => {
    it.each([{}, { ENABLE_READ_TOOLS: 'false', ENABLE_WRITE_TOOLS: 'true', ENABLE_MANAGEMENT_TOOLS: 'true' }])(
        'preserves all 18 schemas and exact tiers with global-only status (%j)',
        async (env) => {
            const h = await setup(env);
            const { tools } = await h.client.listTools();
            expect(tools).toHaveLength(18);
            for (const tier of ['read', 'write', 'management'] as const) {
                expect(
                    h.allToolDefinitions
                        .filter((d) => d.requiredRole === tier)
                        .map((d) => d.name)
                        .sort(),
                ).toEqual(tierNames[tier]);
            }
            for (const tool of tools) {
                const def = h.allToolDefinitions.find((d) => d.name === tool.name)!;
                expect(tool.description!.startsWith(`${def.description}\n\n`)).toBe(true);
                expect(tool.description).toContain(`Required tier: ${def.requiredRole}.`);
                expect(tool.description).toContain(
                    h.config.capabilities[`${def.requiredRole}Tools`]
                        ? 'Enabled by server-global policy'
                        : 'disabled by server-global policy',
                );
                expect(tool.description).toContain(
                    'Caller authorization, profile/resource scope, backend permissions, and tool-specific policy independently apply.',
                );
                expect(tool.description!.slice(def.description.length)).not.toMatch(
                    /set\s+ENABLE_|=true|direct.driver|ALLOW_AGGREGATE_WRITE_STAGES/i,
                );
                for (const value of sensitive) expect(tool.description).not.toContain(value);
            }
            // Baseline b967704, SDK 1.17.5: excludes only descriptions; includes names, titles and full JSON schemas.
            const digest = createHash('sha256')
                .update(JSON.stringify(tools.map(({ description, ...rest }) => rest)))
                .digest('hex');
            expect(digest).toBe('ae946a1057312039b088bc5a7a6a88425c25a9d2e7edb735801c03d569521a93');
            h.noBackend();
        },
    );

    it.each(Object.entries(deniedInputs))(
        'default-off %s denies valid input before every backend/handler spy',
        async (name, args) => {
            const h = await setup();
            const def = h.allToolDefinitions.find((d) => d.name === name)!;
            expect(z.object(def.inputSchema).safeParse(args).success).toBe(true);
            globalDenial(await h.call(name, args), def.requiredRole);
            h.noBackend();
            expect(h.audit).toHaveBeenCalledWith(expect.stringContaining('"decision":"deny"'));
        },
    );

    it.each([false, true])(
        'argument reserialization, confirmations and flag-like args cannot enable a tier (JSON=%s)',
        async (asJson) => {
            const h = await setup();
            for (const [name, fixture] of Object.entries(deniedInputs)) {
                const args = { ...fixture, ENABLE_WRITE_TOOLS: true, ENABLE_MANAGEMENT_TOOLS: true };
                if (asJson)
                    for (const key of ['keys', 'options', 'documents', 'filter', 'query', 'update', 'ops']) {
                        if (key in args)
                            (args as Record<string, unknown>)[key] = JSON.stringify(
                                (args as Record<string, unknown>)[key],
                            );
                    }
                const def = h.allToolDefinitions.find((d) => d.name === name)!;
                expect(z.object(def.inputSchema).safeParse(args).success).toBe(true);
                globalDenial(await h.call(name, args), def.requiredRole);
            }
            h.noBackend();
        },
    );

    it('authorized reads actually reach the mocked backend with write/management defaults off', async () => {
        const h = await setup({}, { allowedRoles: undefined });
        expect(payload(await h.call('list_indexes', resource, ['reader']))).toEqual({
            indexes: [{ name: '_id_' }],
            count: 1,
        });
        expect(payload(await h.call('find_documents', { ...resource, query: { x: 1 } }, ['reader'])).documents).toEqual(
            [{ x: 1 }],
        );
        expect(h.collection.listIndexes).toHaveBeenCalledOnce();
        expect(h.collection.find).toHaveBeenCalledWith({ x: 1 }, { skip: 0, limit: 100, maxTimeMS: 30000 });
        expect(h.connect).toHaveBeenCalledTimes(2);
        expect(h.close).toHaveBeenCalledTimes(2);
    });

    it('reads-off denies even with writes enabled and a management caller/profile', async () => {
        const h = await setup({ ENABLE_READ_TOOLS: 'false', ENABLE_WRITE_TOOLS: 'true' });
        globalDenial(await h.call('list_indexes', resource), 'read');
        h.noBackend();
    });

    it('caller authorization is checked per request without changing discovery or caching a grant', async () => {
        const h = await setup({ ENABLE_MANAGEMENT_TOOLS: 'true' });
        const before = await h.client.listTools();
        expect((await h.call('create_index', deniedInputs.create_index)).isError).not.toBe(true);
        const denied = await h.call('create_index', deniedInputs.create_index, ['reader']);
        expect(denied.isError).toBe(true);
        expect(payload(denied).error).toContain('Caller is not authorized');
        expect(h.collection.createIndex).toHaveBeenCalledOnce();
        expect(h.connect).toHaveBeenCalledOnce();
        expect(await h.client.listTools()).toEqual(before);
    });

    it.each(['list_indexes', 'insert_documents', 'create_index'])(
        'global-on %s still requires caller authorization before connecting',
        async (name) => {
            const h = await setup({ ENABLE_WRITE_TOOLS: 'true', ENABLE_MANAGEMENT_TOOLS: 'true' });
            const result = await h.call(name, deniedInputs[name] || resource, []);
            expect(result.isError).toBe(true);
            expect(payload(result).error).toContain('Caller is not authorized');
            h.noBackend();
        },
    );

    it('selects exact profile roles on each call without changing global discovery', async () => {
        const profiles = Object.fromEntries(
            ['permissive', 'read-only'].map((name) => [
                name,
                {
                    authMode: 'connectionString',
                    uri: 'mongodb://sentinel-uri',
                    ...(name === 'permissive' ? { allowedRoles: ['management'] } : {}),
                },
            ]),
        );
        const h = await setup({ ENABLE_MANAGEMENT_TOOLS: 'true', CONNECTION_PROFILES: JSON.stringify(profiles) });
        const before = await h.client.listTools();
        const args = { ...deniedInputs.create_index, connection_profile: 'permissive' };
        expect((await h.call('create_index', args)).isError).not.toBe(true);
        const result = await h.call('create_index', { ...args, connection_profile: 'read-only' });
        expect(result.isError).toBe(true);
        expect(payload(result).error).toContain("Tool tier 'management' is not allowed");
        expect(h.collection.createIndex).toHaveBeenCalledOnce();
        expect(h.connect).toHaveBeenCalledOnce();
        expect(await h.client.listTools()).toEqual(before);
    });

    it.each([
        ['insert_documents', undefined],
        ['create_index', undefined],
        ['insert_documents', ['read']],
        ['list_indexes', []],
        ['list_indexes', ['management']],
        ['insert_documents', ['management']],
    ] as [string, ToolRole[] | undefined][])(
        'global-on still denies %s for exact profile roles %j',
        async (name, roles) => {
            const h = await setup(
                { ENABLE_WRITE_TOOLS: 'true', ENABLE_MANAGEMENT_TOOLS: 'true' },
                { allowedRoles: roles },
            );
            const result = await h.call(name, deniedInputs[name] || resource);
            expect(result.isError).toBe(true);
            expect(payload(result).error).toContain('is not allowed for connection profile');
            h.noBackend();
        },
    );

    it.each([false, true])(
        'trusted stdio does not bypass global or profile policy (globally enabled=%s)',
        async (enabled) => {
            const h = await setup(
                { TRANSPORT: 'stdio', TRUST_LOCAL_STDIO: 'true', ENABLE_WRITE_TOOLS: String(enabled) },
                { allowedRoles: enabled ? ['read'] : ['read', 'write', 'management'] },
            );
            const result = await h.call('insert_documents', deniedInputs.insert_documents, []);
            if (enabled) expect(payload(result).error).toContain("Tool tier 'write' is not allowed");
            else globalDenial(result, 'write');
            expect(result.isError).toBe(true);
            h.noBackend();
        },
    );

    it('current_ops stays management inspection, not a write-tier operation', async () => {
        const h = await setup({ ENABLE_MANAGEMENT_TOOLS: 'true' }, { allowedRoles: ['management'] });
        expect((await h.call('current_ops', deniedInputs.current_ops)).isError).not.toBe(true);
        expect(h.database.command).toHaveBeenCalledWith({ currentOp: true, $ownOps: true });
        expect(h.collection.insertOne).not.toHaveBeenCalled();
        expect(h.collection.createIndex).not.toHaveBeenCalled();
    });

    it.each(['source', 'destination'])('resource deny-wins remains pre-connection for %s', async (target) => {
        const h = await setup(
            { ENABLE_MANAGEMENT_TOOLS: 'true' },
            {
                deniedCollections: { [resource.db_name]: [target === 'source' ? 'items' : 'renamed'] },
            },
        );
        const result = await h.call('rename_collection', deniedInputs.rename_collection);
        expect(result.isError).toBe(true);
        expect(payload(result).error).toContain('is denied');
        h.noBackend();
    });

    it.each(['$out', '$merge'])(
        'aggregation %s remains denied after connection but before any command',
        async (stage) => {
            const h = await setup();
            const pipeline = [{ [stage]: stage === '$out' ? 'renamed' : { into: 'renamed' } }];
            for (const name of ['aggregate', 'explain_operation']) {
                const result = await h.call(name, { ...resource, pipeline, operation: 'aggregate' });
                expect(result.isError).toBe(true);
                expect(payload(result).error).toContain(`Aggregation stage ${stage} is disabled`);
            }
            expect(h.connect).toHaveBeenCalledTimes(2);
            expect(h.collection.aggregate).not.toHaveBeenCalled();
            expect(h.database.command).not.toHaveBeenCalled();
        },
    );

    it('a read-only aggregation remains usable', async () => {
        const h = await setup();
        expect(payload(await h.call('aggregate', { ...resource, pipeline: [{ $match: { x: 1 } }] })).results).toEqual([
            { x: 1 },
        ]);
        expect(h.collection.aggregate).toHaveBeenCalledOnce();
    });

    it('destructive confirmation mismatch still stops the command after connection', async () => {
        const h = await setup({ ENABLE_MANAGEMENT_TOOLS: 'true' });
        const result = await h.call('drop_index', { ...deniedInputs.drop_index, confirm_index_name: 'wrong' });
        expect(result.isError).toBe(true);
        expect(payload(result).error).toContain('does not match the target resource');
        expect(h.connect).toHaveBeenCalledOnce();
        expect(h.collection.dropIndex).not.toHaveBeenCalled();
    });

    it('full-collection protection remains pre-connection when write tier is on', async () => {
        const h = await setup({ ENABLE_WRITE_TOOLS: 'true' });
        const result = await h.call('delete_documents', {
            ...deniedInputs.delete_documents,
            confirm_full_collection_operation: false,
        });
        expect(result.isError).toBe(true);
        expect(payload(result).error).toContain('confirm_full_collection_operation=true');
        h.noBackend();
    });

    it('malformed input and unknown tools follow SDK errors, not capability refusal guidance', async () => {
        const h = await setup();
        for (const [name, args] of [
            ['create_index', {}],
            ['unknown_tool', {}],
        ] as const) {
            await expect(h.call(name, args)).rejects.toMatchObject({ code: -32602 });
        }
        h.noBackend();
    });
});
