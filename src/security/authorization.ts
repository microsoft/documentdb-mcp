import { config, type ToolRole } from '../config';
import { getRequestContext } from './requestContext';

const roleRank: Record<ToolRole, number> = {
    read: 1,
    write: 2,
    management: 3,
};

function configuredValuesForRole(role: ToolRole): string[] {
    if (role === 'management') return config.authorization.managementRoleValues;
    if (role === 'write') return config.authorization.writeRoleValues;
    return config.authorization.readRoleValues;
}

function principalHasDirectRole(role: ToolRole): boolean {
    const principal = getRequestContext()?.principal;
    if (!principal) return false;
    const allowedValues = configuredValuesForRole(role);
    if (allowedValues.length === 0) return false;
    const claimValues = new Set([...principal.roles, ...principal.groups, ...principal.scopes]);
    return allowedValues.some((value) => claimValues.has(value));
}

export function getPrincipalEffectiveRole(): ToolRole | undefined {
    if (principalHasDirectRole('management')) return 'management';
    if (principalHasDirectRole('write')) return 'write';
    if (principalHasDirectRole('read')) return 'read';
    return undefined;
}

export function assertAuthorized(requiredRole: ToolRole): void {
    if (!config.auth.required || (config.transport === 'stdio' && config.trustLocalStdio)) {
        return;
    }
    const effectiveRole = getPrincipalEffectiveRole();
    if (!effectiveRole || roleRank[effectiveRole] < roleRank[requiredRole]) {
        throw new Error(`Caller is not authorized for '${requiredRole}' MCP tools.`);
    }
}

const capabilityLabels: Record<ToolRole, { label: string; flag: string }> = {
    read: { label: 'Read', flag: 'ENABLE_READ_TOOLS' },
    write: { label: 'Write', flag: 'ENABLE_WRITE_TOOLS' },
    management: { label: 'Management', flag: 'ENABLE_MANAGEMENT_TOOLS' },
};

function capabilityDisabledMessage(requiredRole: ToolRole): string {
    const { label, flag } = capabilityLabels[requiredRole];
    return (
        `${label} tools are disabled by server-global policy (${flag}). ` +
        'Ask the server operator whether this operation is authorized. ' +
        'Changing tool arguments or retrying cannot enable this tier.'
    );
}

/** Describes startup-configured global policy only, never a caller or selected profile's permissions. */
export function describeCapability(requiredRole: ToolRole): string {
    const state = config.capabilities[`${requiredRole}Tools`]
        ? `Enabled by server-global policy (${capabilityLabels[requiredRole].flag}); this is not an access grant.`
        : capabilityDisabledMessage(requiredRole);
    return (
        `Required tier: ${requiredRole}. ${state} ` +
        'Caller authorization, profile/resource scope, backend permissions, and tool-specific policy independently apply.'
    );
}

export function assertCapabilityEnabled(requiredRole: ToolRole): void {
    if (requiredRole === 'read' && !config.capabilities.readTools) {
        throw new Error(capabilityDisabledMessage(requiredRole));
    }
    if (requiredRole === 'write' && !config.capabilities.writeTools) {
        throw new Error(capabilityDisabledMessage(requiredRole));
    }
    if (requiredRole === 'management' && !config.capabilities.managementTools) {
        throw new Error(capabilityDisabledMessage(requiredRole));
    }
}
