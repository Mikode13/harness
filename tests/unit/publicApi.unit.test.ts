import { describe, expect, expectTypeOf, it } from 'vitest';
import * as harness from '../../src/index.ts';
import type {
	Agent,
	AgentAsToolOptions,
	ApprovalDecision,
	ApprovalRequest,
	Asker,
	Approver,
	AgentModel,
	AgentProvider,
	AgentResponse,
	CacheLifetime,
	Callback,
	CheckResult,
	CheckStatus,
	CommandArgument,
	CommandDefinition,
	CommandLine,
	CommandParameter,
	CommandRole,
	CommitQuestion,
	CommittedRun,
	Commands,
	ConversationAgent,
	ConversationSnapshot,
	CreateAgentOptions,
	CreateLLMAgentOptions,
	CreateLLMOrchestratorOptions,
	CreateOrchestratorOptions,
	CreateWorkflowOptions,
	DelegationTool,
	FileTool,
	History,
	HistoryRun,
	ILogger,
	JSONSchema,
	Move,
	MoveOptions,
	PhaseLimits,
	PhaseResult,
	ProgressEvent,
	QuestionOption,
	ReasoningEffort,
	RecordedDelegation,
	RecordedFailure,
	RecordedOrigin,
	RememberableDecision,
	RequiredCheck,
	RoleCacheLifetimes,
	RoleModel,
	RoleModels,
	RoleSteps,
	RoleTokens,
	RunEntry,
	RunOptions,
	RunRecordCallback,
	RunStatus,
	SecretRules,
	Session,
	SessionAgent,
	SessionSnapshot,
	StepContext,
	TextMatch,
	Tokens,
	Tool,
	ToolDefinition,
	ToolRisk,
	UserQuestion,
	Validator,
	Verification,
	Workflow,
	WorkflowResult,
	WorkflowCodeStage,
	WorkflowCodeStageDefinition,
	WorkflowStage,
	WorkflowStageBinder,
	WorkflowStageDefinition,
	WorkflowStageName,
	WorkflowStageReport,
	WorkflowTransition,
	Workspace,
	WorkspaceOptions,
	WorkspaceRoot,
	WorktreeRemoval,
} from '../../src/index.ts';

// Everything src/index.ts exports is public: removing an export is a breaking change, and
// adding one is a feature.
describe('public API', () => {
	it('exports exactly these values', () => {
		expect(Object.keys(harness).sort()).toEqual([
			'HistoryExpiredError',
			'Inbox',
			'InvalidAgentConfigError',
			'InvalidSnapshotError',
			'NothingToMoveError',
			'RecoverableCommittedRunError',
			'RecoverableError',
			'RunInProgressError',
			'UnknownRunError',
			'UnrecoverableCommittedRunError',
			'UnrecoverableError',
			'UnsupportedSnapshotVersionError',
			'WorkspaceBusyError',
			'WorkspaceMovedError',
			'agentAsTool',
			'agentModels',
			'agentProviders',
			'agentReasoningEfforts',
			'createAgent',
			'createFileTools',
			'createHistory',
			'createLLMAgent',
			'createLLMOrchestrator',
			'createOrchestrator',
			'createWorkflow',
			'createWorkspace',
			'createWorkspaceTools',
			'createWorktree',
			'defineTool',
			'defineWorkflowStages',
			'historyStart',
			'isAbortError',
			'isAgentProvider',
			'isLLMModelOf',
			'isLLMReasoningEffortOf',
			'isModelOf',
			'isReasoningEffortOf',
			'llmModels',
			'llmReasoningEfforts',
			'rememberApprovals',
			'runRecordVersion',
		]);
	});

	// Types leave nothing at runtime, so the import above is the check: `tsc -p tests` fails
	// when one of them stops being exported. A new type export belongs in that list too.
	it('exports these types', () => {
		expectTypeOf<
			[
				Agent,
				AgentAsToolOptions,
				ApprovalDecision,
				ApprovalRequest,
				Asker,
				Approver,
				AgentModel,
				AgentProvider,
				AgentResponse,
				CacheLifetime,
				Callback,
				CheckResult,
				CheckStatus,
				CommandArgument,
				CommandDefinition,
				CommandLine,
				CommandParameter,
				CommandRole,
				CommitQuestion,
				CommittedRun,
				Commands,
				ConversationAgent,
				ConversationSnapshot,
				CreateAgentOptions,
				CreateLLMAgentOptions,
				CreateLLMOrchestratorOptions,
				CreateOrchestratorOptions,
				CreateWorkflowOptions<unknown, unknown>,
				DelegationTool,
				FileTool,
				History,
				HistoryRun,
				ILogger,
				JSONSchema,
				Move,
				MoveOptions,
				PhaseLimits,
				PhaseResult,
				ProgressEvent,
				QuestionOption,
				ReasoningEffort,
				RecordedDelegation,
				RecordedFailure,
				RecordedOrigin,
				RememberableDecision,
				RequiredCheck,
				RoleCacheLifetimes,
				RoleModel,
				RoleModels,
				RoleSteps,
				RoleTokens,
				RunEntry,
				RunOptions,
				RunRecordCallback,
				RunStatus,
				SecretRules,
				Session,
				SessionAgent,
				SessionSnapshot,
				StepContext,
				TextMatch,
				Tokens,
				Tool,
				ToolDefinition,
				ToolRisk,
				UserQuestion,
				Validator<unknown>,
				Verification,
				Workflow<unknown, unknown>,
				WorkflowResult<unknown>,
				WorkflowCodeStage<{ a: string }, unknown>,
				WorkflowCodeStageDefinition<{ a: string }, 'a', unknown>,
				WorkflowStage<{ a: string }, unknown>,
				WorkflowStageBinder<{ a: string }, unknown>,
				WorkflowStageDefinition<{ a: string }, 'a', unknown, unknown>,
				WorkflowStageName<{ a: string }>,
				WorkflowStageReport,
				WorkflowTransition<{ a: string }, unknown>,
				Workspace,
				WorkspaceOptions,
				WorkspaceRoot,
				WorktreeRemoval,
			]
		>().not.toBeNever();

		expectTypeOf(harness.agentModels).toExtend<Record<AgentProvider, readonly AgentModel[]>>();
		expectTypeOf(harness.agentReasoningEfforts).toExtend<
			Record<AgentProvider, readonly ReasoningEffort[]>
		>();
		expectTypeOf(harness.llmModels).toExtend<Record<AgentProvider, readonly AgentModel[]>>();
		expectTypeOf(harness.llmReasoningEfforts).toExtend<
			Record<AgentProvider, readonly ReasoningEffort[]>
		>();

		const model = '' as string;
		if (harness.isModelOf('anthropic', model)) {
			expectTypeOf(model).toEqualTypeOf<(typeof harness.agentModels)['anthropic'][number]>();
		}
		const effort = '' as string;
		if (harness.isReasoningEffortOf('openai', effort)) {
			expectTypeOf(effort).toEqualTypeOf<
				(typeof harness.agentReasoningEfforts)['openai'][number]
			>();
		}
		const llmModel = '' as string;
		if (harness.isLLMModelOf('anthropic', llmModel)) {
			expectTypeOf(llmModel).toEqualTypeOf<(typeof harness.llmModels)['anthropic'][number]>();
		}
		const llmEffort = '' as string;
		if (harness.isLLMReasoningEffortOf('openai', llmEffort)) {
			expectTypeOf(llmEffort).toEqualTypeOf<
				(typeof harness.llmReasoningEfforts)['openai'][number]
			>();
		}
	});
});
