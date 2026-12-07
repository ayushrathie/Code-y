import { ValidationFailureReason } from './validator';

export type RouteMode = 'auto' | 'local' | 'cloud';
export type PrivacyLevel = 'local-only' | 'ask-before-cloud' | 'allow-cloud';
export type TargetRoute = 'local' | 'cloud';
export type ChatMode = 'ask' | 'edit' | 'agent';

export interface RouteRequestInput {
  mode: RouteMode;
  chatMode?: ChatMode;
  privacyLevel: PrivacyLevel;
  prompt: string;
  userMarkedHard?: boolean;
  openFileCount?: number;
  contextLineCount?: number;
  localAvailable: boolean;
  hasCloudKey: boolean;
}

export interface RouteDecision {
  route: TargetRoute | 'blocked';
  reason: string;
  requiresCloudApproval: boolean;
  fallbackFromLocal?: boolean;
}

export interface EscalationDecision {
  shouldEscalate: boolean;
  requiresCloudApproval: boolean;
  reason: string;
}

export interface EscalationLogEntry {
  timestamp: string;
  reason: ValidationFailureReason | 'local_unavailable' | 'local_error';
  fromModel: string;
  toModel: string;
  detail?: string;
}

const MULTI_FILE_PATTERNS = [
  /\b(across|all|multiple|several)\s+files\b/i,
  /\b(refactor|architect|migrate|redesign|scaffold)\b/i,
  /\b(from\s+a\s+to\s+z|full\s+app|social\s+network|website|multi-?file)\b/i,
  /\bwhole\s+(repo|project|codebase)\b/i,
];

const SHORT_LOCAL_PATTERNS = [
  /\b(add\s+(a\s+)?comment|comment\s+above|rename|commit\s+message|explain\s+this)\b/i,
];

export function decideInitialRoute(input: RouteRequestInput): RouteDecision {
  const {
    mode,
    chatMode = 'edit',
    privacyLevel,
    prompt,
    userMarkedHard = false,
    openFileCount = 1,
    contextLineCount = 0,
    localAvailable,
    hasCloudKey,
  } = input;

  if (privacyLevel === 'local-only') {
    if (mode === 'cloud') {
      return {
        route: 'blocked',
        reason: 'Privacy level is set to "local-only". Cloud calls are disabled.',
        requiresCloudApproval: false,
      };
    }
    if (!localAvailable) {
      return {
        route: 'blocked',
        reason: 'Ollama is offline and privacy level is "local-only".',
        requiresCloudApproval: false,
      };
    }
    return {
      route: 'local',
      reason: 'Privacy level is "local-only".',
      requiresCloudApproval: false,
    };
  }

  if (mode === 'local') {
    if (!localAvailable) {
      return {
        route: 'blocked',
        reason: 'Ollama is unreachable. Start Ollama or switch route to Auto/Cloud.',
        requiresCloudApproval: false,
      };
    }
    return {
      route: 'local',
      reason: 'User selected Local mode.',
      requiresCloudApproval: false,
    };
  }

  if (mode === 'cloud') {
    if (!hasCloudKey) {
      return {
        route: 'blocked',
        reason: 'No cloud API key configured. Run "Code-Y: Set API Key" first.',
        requiresCloudApproval: false,
      };
    }
    return {
      route: 'cloud',
      reason: 'User selected Cloud mode.',
      requiresCloudApproval: privacyLevel === 'ask-before-cloud',
    };
  }

  // Agent (Beta) defaults to the cloud provider unless the user explicitly picked Local.
  if (chatMode === 'agent' && mode === 'auto') {
    if (!hasCloudKey) {
      return {
        route: 'blocked',
        reason: 'Agent (Beta) defaults to Cloud, but no cloud API key is configured. Add an API key or select Local.',
        requiresCloudApproval: false,
      };
    }
    return {
      route: 'cloud',
      reason: 'Agent (Beta) defaults to Cloud unless you pick Local.',
      requiresCloudApproval: privacyLevel === 'ask-before-cloud',
    };
  }

  // Auto mode rules
  if (!localAvailable) {
    if (hasCloudKey) {
      return {
        route: 'cloud',
        reason: 'Ollama is unavailable; falling back to cloud in Auto mode.',
        requiresCloudApproval: privacyLevel === 'ask-before-cloud',
        fallbackFromLocal: true,
      };
    }
    return {
      route: 'blocked',
      reason: 'Ollama is unavailable and no cloud API key is configured.',
      requiresCloudApproval: false,
    };
  }

  if (userMarkedHard) {
    if (!hasCloudKey) {
      return {
        route: 'local',
        reason: 'Task marked as hard, but no cloud key is set; staying local.',
        requiresCloudApproval: false,
      };
    }
    return {
      route: 'cloud',
      reason: 'User marked task as hard.',
      requiresCloudApproval: privacyLevel === 'ask-before-cloud',
    };
  }

  const isMultiFile = MULTI_FILE_PATTERNS.some((re) => re.test(prompt));
  const isLongPromptOrContext = prompt.length > 1500 || contextLineCount > 250 || openFileCount > 6;
  const isExplicitShortLocal = SHORT_LOCAL_PATTERNS.some((re) => re.test(prompt));

  if ((isMultiFile || isLongPromptOrContext) && !isExplicitShortLocal) {
    if (hasCloudKey) {
      return {
        route: 'cloud',
        reason: isMultiFile
          ? 'Multi-file or architectural task routed to cloud.'
          : 'Long-context task routed to cloud.',
        requiresCloudApproval: privacyLevel === 'ask-before-cloud',
      };
    }
  }

  return {
    route: 'local',
    reason: 'Short, single-file task routed to local Ollama.',
    requiresCloudApproval: false,
  };
}

export function decideEscalation(params: {
  mode: RouteMode;
  privacyLevel: PrivacyLevel;
  hasCloudKey: boolean;
  failureReason: ValidationFailureReason | 'local_unavailable' | 'local_error';
}): EscalationDecision {
  const { mode, privacyLevel, hasCloudKey, failureReason } = params;

  if (mode !== 'auto') {
    return {
      shouldEscalate: false,
      requiresCloudApproval: false,
      reason: `Escalation disabled in ${mode} mode.`,
    };
  }

  if (privacyLevel === 'local-only') {
    return {
      shouldEscalate: false,
      requiresCloudApproval: false,
      reason: 'Privacy level is "local-only"; cannot escalate to cloud.',
    };
  }

  if (!hasCloudKey) {
    return {
      shouldEscalate: false,
      requiresCloudApproval: false,
      reason: 'No cloud API key configured for escalation.',
    };
  }

  return {
    shouldEscalate: true,
    requiresCloudApproval: privacyLevel === 'ask-before-cloud',
    reason: `Local reply failed validation (${failureReason}); escalating to cloud.`,
  };
}
