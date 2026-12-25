import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	type Agent,
	type AgentResponse,
	type Asker,
	type CacheLifetime,
	type ConversationSnapshot,
	createFileTools,
	createLLMAgent,
	createLLMOrchestrator,
	type EffortByComplexity,
	isLLMReasoningEffortOf,
	type RoleCacheLifetimes,
	type RoleModel,
	type RoleModels,
	type RunEntry,
	type SessionSnapshot,
	taskComplexities,
	type Verification,
} from '../../src/index.ts';
import { ConversationEffort } from '../../src/agent/domain/complexity.ts';
import { recordedFailureOf } from '../../src/agent/domain/recordingAgent.ts';

import {
	llmOrchestratorRolesFor,
	orchestratorRolesOf,
} from '../../src/factory/infrastructure/agentLLMFactory.ts';
import { reviewerPrompt } from '../../src/orchestration/domain/model/phasedOrchestrator.ts';
import {
	gradeFeedback,
	gradePlan,
	gradeRubric,
	type Item,
	itemsOf,
	type FeedbackVerdict,
	type Judged,
	type JudgeName,
	planCoverage,
	type PlanVerdict,
	rubricScore,
	type RubricVerdict,
} from './judge.ts';
import { type AgentModels, metricsOf, type RunMetrics } from './metrics.ts';
import { hourLongKey } from './prices.ts';
import { type CheckName, checkNames, type Task, taskFile } from './tasks.ts';
import {
	applyOverlay,
	changesSinceStart,
	forbiddenMatches,
	prepareWorkspace,
	removeWorkspace,
	restoreConfiguration,
	runCheck,
	stateDirectoryOf,
	taskCommands,
	taskFormatter,
	testFiles,
} from './workspace.ts';

/** The role configurations `createLLMOrchestrator` offers: a provider for every role, or its mix. */
export const profiles = ['default', 'anthropic', 'openai'] as const;
export type Profile = (typeof profiles)[number];

/**
 * How a task is carried out: by `createLLMOrchestrator`'s workflow, or by one agent of
 * `createLLMAgent` on the executor's model, with the executor's tools and commands, so the two can
 * be compared on the same task.
 */
export const paths = ['workflow', 'agent'] as const;
export type Path = (typeof paths)[number];

/** How one eval run is set up. */
export interface RunSettings {
	profile: Profile;
	/**
	 * The roles' providers, models, efforts and efforts by complexity over the profile's, as
	 * `createLLMOrchestrator` takes them.
	 */
	roles?: RoleModels;
	path: Path;
	/** Where this run's files go: its result, its records and the workspace it left. */
	folder: string;
	/** The judges that grade quality; none to skip grading. */
	judges: readonly JudgeName[];
	/** Replaces the task's pause between prompts, to try a task quickly. */
	pauseMinutes?: number;
	/**
	 * On the `agent` path, the effort of each prompt in place of the executor's, one for each of
	 * the task's prompts. The agent is built again from its saved conversation before each prompt
	 * after the first, as a server would, so a change of effort mid-conversation shows what it
	 * costs through the cache.
	 */
	efforts?: readonly RoleModel['reasoningEffort'][];
	/**
	 * How long Anthropic keeps the cache of each role it names, as `createLLMOrchestrator`
	 * takes it; on the `agent` path, the executor's is the agent's. Each role it keeps for an hour
	 * is priced at the hour-long write.
	 */
	cacheLifetimes?: RoleCacheLifetimes;
}

// The explorers the roles send, on their provider's cheap model, as `createLLMOrchestrator` builds them.
const explorerModels = { anthropic: 'haiku', openai: 'gpt-6-luna' } as const;

type RoleName = 'planner' | 'executor' | 'reviewer';
const roleNames: readonly RoleName[] = ['planner', 'executor', 'reviewer'];

/**
 * The roles a command line asks for: `model`, as `provider:model:effort`, for every role, then each
 * of `roles`, as `role=provider:model:effort`, for that role. Each model and effort is checked by
 * its provider's client when the role is built.
 *
 * @throws {Error} naming what is malformed.
 */
export function rolesFromArguments(
	model: string | undefined,
	roles: readonly string[] = [],
): RoleModels | undefined {
	const parse = (text: string): RoleModel => {
		const [provider, name, effort, ...rest] = text.split(':');
		if (
			(provider !== 'anthropic' && provider !== 'openai') ||
			!name ||
			!effort ||
			rest.length > 0
		) {
			throw new Error(`"${text}" is not provider:model:effort, such as anthropic:opus:high`);
		}
		return {
			provider,
			model: name as RoleModel['model'],
			reasoningEffort: effort as RoleModel['reasoningEffort'],
		};
	};
	const chosen: RoleModels = {};
	if (model !== undefined) {
		const every = parse(model);
		for (const role of roleNames) chosen[role] = every;
	}
	for (const each of roles) {
		const [role, text] = each.split('=');
		const name = roleNames.find(known => known === role);
		if (name === undefined || text === undefined) {
			throw new Error(
				`"${each}" is not role=provider:model:effort, the role planner, executor or reviewer`,
			);
		}
		chosen[name] = parse(text);
	}
	return Object.keys(chosen).length === 0 ? undefined : chosen;
}

/**
 * The cache lifetimes a command line asks for: each of `given`, as `lifetime` for every role on
 * Anthropic, or `role=lifetime` for that role, after the ones before it. Five minutes is the
 * default, so only the roles kept for an hour are kept: a measurement given `5m` is one given
 * nothing, and joins it.
 *
 * @throws {Error} naming what is malformed, or a role named that runs on OpenAI.
 */
export function cacheLifetimesFromArguments(
	given: readonly string[],
	settings: Pick<RunSettings, 'profile' | 'roles' | 'path'>,
): RoleCacheLifetimes | undefined {
	const roles = rolesOf(settings);
	// One agent on the executor's model carries out the `agent` path: the other roles never run.
	const running = settings.path === 'agent' ? (['executor'] as const) : roleNames;
	const lifetimeOf = (text: string): CacheLifetime => {
		if (text !== '5m' && text !== '1h')
			throw new Error(`"${text}" is not a cache lifetime, 5m or 1h`);
		return text;
	};
	const chosen: RoleCacheLifetimes = {};
	// Whether an hour was asked for at all: one that ends up on no running role changes nothing.
	const hourAsked = given.some(each => each.split('=').at(-1) === '1h');
	for (const each of given) {
		const [first, second, ...rest] = each.split('=');
		if (first === undefined || rest.length > 0)
			throw new Error(`"${each}" is not lifetime or role=lifetime`);
		if (second === undefined) {
			const lifetime = lifetimeOf(first);
			for (const role of roleNames)
				if (roles[role].provider === 'anthropic') chosen[role] = lifetime;
			continue;
		}
		const role = roleNames.find(known => known === first);
		if (role === undefined)
			throw new Error(`"${each}" names no role: planner, executor or reviewer`);
		if (roles[role].provider !== 'anthropic') {
			throw new Error(`"${each}": the ${role} runs on OpenAI, whose cache lifetime is its own`);
		}
		chosen[role] = lifetimeOf(second);
	}
	// In the roles' own order, so the same lifetimes given in another order are the same setting.
	const hourLong = running.filter(role => chosen[role] === '1h');
	if (hourLong.length === 0) {
		if (hourAsked) {
			throw new Error(
				`--cache-lifetime keeps nothing for an hour: no role it names runs on Anthropic${settings.path === 'agent' ? ' on --path agent, whose agent is the executor' : ''}`,
			);
		}
		return undefined;
	}
	return Object.fromEntries(hourLong.map(role => [role, '1h' as const]));
}

/**
 * The run's roles with the effort policies a command line asks for: each of `given`, as
 * `complexity:effort,...` for every role that runs, or `role=complexity:effort,...` for that one,
 * in place of any before it. Each is checked now as the role would check it, so a wrong one fails
 * before anything is paid for.
 *
 * @throws {Error} naming what is malformed, or a policy its role cannot follow.
 */
export function withEffortPolicies(
	given: readonly string[],
	settings: Pick<RunSettings, 'profile' | 'roles' | 'path'>,
): RoleModels | undefined {
	if (given.length === 0) return settings.roles;
	const roles = rolesOf(settings);
	// One agent on the executor's model carries out the `agent` path: the other roles never run.
	const running = settings.path === 'agent' ? (['executor'] as const) : roleNames;
	// The last policy given for each role: one a later policy replaces is never checked against it.
	const chosen = new Map<
		RoleName,
		{ given: string; policy: EffortByComplexity<RoleModel['reasoningEffort']> }
	>();
	for (const each of given) {
		const [first = '', second, ...rest] = each.split('=');
		if (rest.length > 0) {
			throw new Error(`"${each}" is not complexity:effort,... or role=complexity:effort,...`);
		}
		const role = running.find(known => known === first);
		if (second !== undefined && role === undefined) {
			throw new Error(`"${each}" names no role that runs: ${running.join(', ')}`);
		}
		const policy = effortPolicyOf(second ?? first);
		for (const name of role ? [role] : running) chosen.set(name, { given: each, policy });
	}
	for (const [name, { given: text, policy }] of chosen) {
		const { provider, reasoningEffort } = roles[name];
		try {
			new ConversationEffort({
				configured: reasoningEffort,
				policy,
				check: effort => {
					if (isLLMReasoningEffortOf(provider, effort)) return effort;
					throw new Error(`"${effort}" is not a reasoning effort of ${provider}`);
				},
			});
		} catch (error) {
			throw new Error(
				`"${text}", for the ${name}: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
		roles[name] = { ...roles[name], effortByComplexity: policy };
	}
	return roles;
}

/** A policy as `complexity:effort,...`, its complexities in their own order whatever the text's. */
function effortPolicyOf(text: string): EffortByComplexity<RoleModel['reasoningEffort']> {
	const efforts = new Map<string, string>();
	for (const pair of text.split(',')) {
		const [complexity, effort, ...rest] = pair.split(':');
		if (!complexity || !effort || rest.length > 0) {
			throw new Error(`"${pair}" is not complexity:effort, such as simple:medium`);
		}
		if (!taskComplexities.some(known => known === complexity)) {
			throw new Error(`"${complexity}" is not a complexity: ${taskComplexities.join(', ')}`);
		}
		if (efforts.has(complexity)) throw new Error(`"${text}" gives ${complexity} twice`);
		efforts.set(complexity, effort);
	}
	return Object.fromEntries(
		taskComplexities.flatMap(complexity => {
			const effort = efforts.get(complexity);
			return effort === undefined ? [] : [[complexity, effort]];
		}),
	);
}

/** Each role's provider, model and effort: the profile's, with the run's `roles` over them. */
export function rolesOf(
	settings: Pick<RunSettings, 'profile' | 'roles'>,
): Record<RoleName, RoleModel> {
	return {
		...llmOrchestratorRolesFor(settings.profile === 'default' ? undefined : settings.profile),
		...settings.roles,
	};
}

/** What `createLLMOrchestrator` is given to build the run's roles. */
function roleOptions(settings: Pick<RunSettings, 'profile' | 'roles' | 'cacheLifetimes'>): {
	provider?: Exclude<Profile, 'default'>;
	roles?: RoleModels;
	cacheLifetime?: RoleCacheLifetimes;
} {
	return {
		...(settings.profile === 'default' ? {} : { provider: settings.profile }),
		...(settings.roles ? { roles: settings.roles } : {}),
		...(settings.cacheLifetimes ? { cacheLifetime: settings.cacheLifetimes } : {}),
	};
}

/**
 * The model of each agent a run may call, to price its steps: each role and the explorers it
 * sends, and `agent`, the one agent of the `agent` path or the reviewer run alone.
 */
export function modelsOf(
	settings: Pick<RunSettings, 'profile' | 'roles' | 'cacheLifetimes'>,
): AgentModels {
	const roles = rolesOf(settings);
	const models: AgentModels = {};
	for (const role of roleNames) {
		const { provider, model } = roles[role];
		models[role] = pricedModel(model, settings.cacheLifetimes?.[role]);
		models[`${role}/explorer`] = explorerModels[provider];
	}
	models.agent = pricedModel(roles.executor.model, settings.cacheLifetimes?.executor);
	return models;
}

/** The model a role's steps are priced at: apart when its cache is kept for an hour. */
function pricedModel(model: string, lifetime: CacheLifetime | undefined): string {
	return lifetime === '1h' ? hourLongKey(model) : model;
}

/**
 * What the agent of the `agent` path is told: the executor's job, for a whole request, with the
 * checks a workflow would require. The workspace's roots and conventions are added by the harness.
 */
export const directAgentInstructions = `You are a coding agent. Carry out the user's request in the repository: read the relevant code first, change it, and add or update meaningful tests for what you change, failure paths included. Keep to the repository's conventions, such as those in AGENTS.md. Run the project's checks with runCommand, test, typecheck and lint, and finish only when they all pass, or say which one fails and why. Then answer with a short summary of what you changed.`;

/** Collects a run's record in memory and in a file, one JSON line per entry. */
class Recorder {
	readonly entries: RunEntry[] = [];
	readonly file: string;

	constructor(file: string) {
		this.file = file;
		writeFileSync(file, '');
	}

	readonly take = (entry: RunEntry): void => {
		this.entries.push(entry);
		appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
	};
}

/** What the tests the agent never saw say about its result. */
export interface HiddenTests {
	passed: number;
	total: number;
	failed: string[];
}

interface VitestReport {
	testResults?: {
		name?: string;
		status?: string;
		message?: string;
		assertionResults?: { status?: string; fullName?: string; failureMessages?: string[] }[];
	}[];
}

/** Copies the task's hidden tests in and runs them alone. */
export function runHidden(task: Task, workspace: string, folder: string): HiddenTests | undefined {
	if (task.hidden === undefined) return undefined;
	applyOverlay(task, workspace, task.hidden);
	const report = join(folder, 'hidden-tests.json');
	const run = runCheck(workspace, 'test', [
		'--reporter=json',
		`--outputFile=${report}`,
		'tests/hidden',
	]);
	let parsed: VitestReport = {};
	try {
		parsed = JSON.parse(readFileSync(report, 'utf8')) as VitestReport;
	} catch {
		// Vitest writes no report when the tests cannot even load: every hidden test failed.
	}
	const files = parsed.testResults ?? [];
	const results = files.flatMap(file => file.assertionResults ?? []);
	const failed = results.flatMap(result =>
		result.status === 'passed' ? [] : [result.fullName ?? 'a test that did not load'],
	);
	// A file that failed with none of its tests failing did not load, or failed outside a test.
	const brokenFiles = files.flatMap(file =>
		file.status === 'failed' &&
		(file.assertionResults ?? []).every(test => test.status === 'passed')
			? [`${file.name ?? 'a hidden test file'}: ${file.message ?? 'it failed outside its tests'}`]
			: [],
	);
	// Vitest fails a run for what no test owns, such as an error thrown after the test that caused it.
	const outside =
		!run.passed && failed.length === 0 && brokenFiles.length === 0
			? [`Vitest failed the run outside any test:\n${run.output.slice(-2000)}`]
			: [];
	const extra = [...brokenFiles, ...outside];
	return {
		passed: results.filter(result => result.status === 'passed').length,
		total: Math.max(results.length + extra.length, 1),
		failed: [...failed, ...extra],
	};
}

/** Which mutants the agent's own tests caught, each a version of one file with one bug. */
export interface Mutants {
	killed: string[];
	survived: string[];
	/**
	 * Some test passed on the file as the agents left it and on the reference's, which every
	 * mutant is a copy of with one bug: only such tests judge the mutants. Without one, no mutant
	 * counts as killed.
	 */
	baselinePassed: boolean;
	/** How many tests judged the mutants. */
	judging?: number;
	/**
	 * The agents' tests left out of the judging, because they fail on their own file or on the
	 * reference's: tests of what only their implementation does, such as retrying a read the
	 * request never said could fail, cannot tell a mutant of the reference from the reference.
	 */
	leftOut?: { on: 'own' | 'reference'; test: string }[];
	/** When no test judged, the end of the tests' output on the file where the last one fell. */
	baselineFailure?: { on: 'own' | 'reference'; output: string };
}

/**
 * Swaps each mutant in for its target and runs `tests`, by default the agent's own. The tests
 * that pass on the agents' file and on the reference's judge: a mutant that makes any of them
 * fail, or not run, is killed.
 */
export function runMutants(
	task: Task,
	workspace: string,
	tests: readonly string[] = testFiles(workspace),
): Mutants | undefined {
	if (task.mutants === undefined) return undefined;
	const { target, directory } = task.mutants;
	const names = readdirSync(join(task.directory, directory)).sort();
	const file = join(workspace, target);
	// The agents may never have written it: then no test of theirs can kill a mutant of it.
	if (!existsSync(file)) return { killed: [], survived: names, baselinePassed: false };
	const original = readFileSync(file);
	const report = join(stateDirectoryOf(workspace), 'mutant-tests.json');
	let output = '';
	// Each test's name, by its file, and whether it passed with `content` in the target.
	const passingWith = (content: Buffer): { all: string[]; passing: Set<string> } => {
		writeFileSync(file, content);
		if (tests.length === 0) {
			output = 'The agents left no tests.';
			return { all: [], passing: new Set() };
		}
		rmSync(report, { force: true });
		const run = runCheck(workspace, 'test', [
			'--reporter=json',
			`--outputFile=${report}`,
			...tests,
		]);
		let parsed: VitestReport | undefined;
		try {
			parsed = JSON.parse(readFileSync(report, 'utf8')) as VitestReport;
		} catch {
			// No report: the tests did not even load, so none passed, and Vitest's own output says why.
		}
		const all: string[] = [];
		const passing = new Set<string>();
		const failures: string[] = [];
		for (const testFile of parsed?.testResults ?? []) {
			const path = relative(workspace, testFile.name ?? '');
			if (testFile.message) failures.push(`${path}: ${testFile.message}`);
			for (const test of testFile.assertionResults ?? []) {
				const name = `${path} > ${test.fullName ?? ''}`;
				all.push(name);
				if (test.status === 'passed') passing.add(name);
				else
					failures.push(
						`${name}: ${(test.failureMessages ?? []).join('\n') || (test.status ?? 'not run')}`,
					);
			}
		}
		output = (parsed ? failures.join('\n\n') : run.output).slice(-4000);
		return { all, passing };
	};
	const killed: string[] = [];
	const survived: string[] = [];
	const leftOut: NonNullable<Mutants['leftOut']> = [];
	let baselineFailure: Mutants['baselineFailure'];
	const judging: string[] = [];
	try {
		mkdirSync(dirname(report), { recursive: true });
		const own = passingWith(original);
		const ownOutput = output;
		const reference = passingWith(readFileSync(join(task.directory, task.reference ?? '', target)));
		for (const test of own.all) {
			if (!own.passing.has(test)) leftOut.push({ on: 'own', test });
			else if (!reference.passing.has(test)) leftOut.push({ on: 'reference', test });
			else judging.push(test);
		}
		if (judging.length === 0) {
			const onOwn = own.passing.size === 0;
			baselineFailure = { on: onOwn ? 'own' : 'reference', output: onOwn ? ownOutput : output };
		}
		for (const name of names) {
			if (judging.length === 0) {
				survived.push(name);
				continue;
			}
			const { passing } = passingWith(readFileSync(join(task.directory, directory, name)));
			(judging.some(test => !passing.has(test)) ? killed : survived).push(name);
		}
	} finally {
		writeFileSync(file, original);
		rmSync(report, { force: true });
	}
	return {
		killed,
		survived,
		baselinePassed: judging.length > 0,
		judging: judging.length,
		...(leftOut.length > 0 ? { leftOut } : {}),
		...(baselineFailure ? { baselineFailure } : {}),
	};
}

/** The average of the judges' scores, from 0 to 1, over the judges that answered. */
export function meanScore(
	judged: readonly Judged<RubricVerdict>[],
	rubric: readonly Item[],
): number | undefined {
	const answered = judged.flatMap(each => ('verdict' in each ? [each.verdict] : []));
	if (answered.length === 0) return undefined;
	return answered.reduce((sum, verdict) => sum + rubricScore(verdict, rubric), 0) / answered.length;
}

/** The result of one run of a `task` task. */
export interface TaskResult {
	kind: 'task';
	/** Per prompt, in order. */
	prompts: { metrics: RunMetrics; seconds: number; response?: AgentResponse }[];
	/** Every prompt's metrics, summed where they add up. */
	cost: number | undefined;
	hidden?: HiddenTests;
	checks: Record<CheckName, boolean>;
	forbidden: string[];
	/**
	 * Configuration files the run changed or added, such as the ESLint or TypeScript settings. They
	 * are put back before the checks, which judge the code by the task's own rules, and a run that
	 * changed any did not pass.
	 */
	configurationChanged: string[];
	mutants?: Mutants;
	/** The reviewer approved every phase of the last prompt, yet a hidden test or a check fails. */
	falseApproval: boolean;
	/** Every prompt of the task ran, and the harness finished each without failing. */
	completed: boolean;
	/**
	 * Passed: the harness finished every prompt, every hidden test and every check pass, by the
	 * task's own configuration, which the run left as it was, and nothing forbidden is left. Code
	 * that passes after a workflow that failed, say in its review, was never delivered.
	 */
	passed: boolean;
	quality?: { score: number | undefined; judges: Judged<RubricVerdict>[] };
	workspace: string;
}

/** One task's agent across its prompts, and how a server would restart it between two. */
interface TaskAgent {
	readonly agent: Agent;
	/**
	 * Saves its conversations through JSON and builds it afresh from them, at `effort` when given:
	 * only the `agent` path takes one.
	 */
	restart(effort?: RoleModel['reasoningEffort']): Promise<TaskAgent>;
}

/** The workflow of `createLLMOrchestrator`, with the task's commands and required checks. */
async function workflowOf(
	task: Task,
	settings: RunSettings,
	workspace: string,
): Promise<TaskAgent> {
	const options = {
		...roleOptions(settings),
		workspace: {
			roots: [{ path: workspace, access: 'write' as const }],
			stateDirectory: stateDirectoryOf(workspace),
		},
		commands: taskCommands(),
		formatter: taskFormatter,
		requiredChecks: task.checks.map(command => ({ command })),
		autoApprove: true,
	};
	const wrap = (agent: Awaited<ReturnType<typeof createLLMOrchestrator>>): TaskAgent => ({
		agent,
		restart: async () => {
			const restore = JSON.parse(JSON.stringify(agent.snapshot())) as SessionSnapshot;
			return wrap(await createLLMOrchestrator({ ...options, restore }));
		},
	});
	return wrap(await createLLMOrchestrator(options));
}

/**
 * One agent of `createLLMAgent` on the executor's provider, model, effort and policy, with the executor's
 * file tools, the task's commands and its formatter. Nothing requires its checks: it is told to
 * run them, which is what a workflow's required checks and review add.
 */
async function directAgentOf(settings: RunSettings, workspace: string): Promise<TaskAgent> {
	const {
		provider,
		model,
		reasoningEffort: executorEffort,
		effortByComplexity,
	} = rolesOf(settings).executor;
	const workspaceOptions = {
		roots: [{ path: workspace, access: 'write' as const }],
		stateDirectory: stateDirectoryOf(workspace),
	};
	const tools = await createFileTools(provider, workspaceOptions, {
		commands: taskCommands(),
		formatter: taskFormatter,
	});
	const build = (
		reasoningEffort: RoleModel['reasoningEffort'] | undefined,
		restore?: ConversationSnapshot,
	) =>
		createLLMAgent(provider, {
			model,
			reasoningEffort,
			// `--efforts` gives each prompt its effort, so the role's own policy must not move it.
			...(effortByComplexity && !settings.efforts ? { effortByComplexity } : {}),
			...(settings.cacheLifetimes?.executor
				? { cacheLifetime: settings.cacheLifetimes.executor }
				: {}),
			systemPrompt: directAgentInstructions,
			workspace: workspaceOptions,
			tools,
			autoApprove: true,
			...(restore ? { restore } : {}),
		});
	const wrap = (
		agent: ReturnType<typeof build>,
		effort: RoleModel['reasoningEffort'] | undefined,
	): TaskAgent => ({
		agent,
		restart: next => {
			const kept = next ?? effort;
			return Promise.resolve(
				wrap(
					build(kept, JSON.parse(JSON.stringify(agent.snapshot())) as ConversationSnapshot),
					kept,
				),
			);
		},
	});
	const first = settings.efforts?.[0] ?? executorEffort;
	return wrap(build(first), first);
}

/**
 * Runs a task's prompts through the workflow of `createLLMOrchestrator`, or one agent on the
 * `agent` path, then checks and grades the result.
 */
export async function runTask(task: Task, settings: RunSettings): Promise<TaskResult> {
	const workspace = prepareWorkspace(task);
	const models = modelsOf(settings);
	const pause = settings.pauseMinutes ?? task.pauseMinutes;
	const prompts: TaskResult['prompts'] = [];
	let current =
		settings.path === 'agent'
			? await directAgentOf(settings, workspace)
			: await workflowOf(task, settings, workspace);
	for (const [index, file] of task.prompts.entries()) {
		if (index > 0) {
			if (pause > 0) await sleep(pause * 60_000);
			// As a server would: the session through JSON, into an agent built afresh.
			const effort = settings.efforts?.[index];
			if (task.restoreBetween || effort !== undefined) current = await current.restart(effort);
		}
		const agent = current.agent;
		const recorder = new Recorder(join(settings.folder, `record-${String(index + 1)}.jsonl`));
		const started = Date.now();
		let response: AgentResponse | undefined;
		try {
			response = await agent.run(taskFile(task, file), {
				signal: AbortSignal.timeout(90 * 60_000),
				complexity: task.complexities[index],
				onRecord: recorder.take,
			});
		} catch {
			// The record's end says how the run failed.
		}
		const metrics = metricsOf(recorder.entries, models);
		prompts.push({
			metrics,
			seconds: (Date.now() - started) / 1000,
			...(response ? { response } : {}),
		});
		// A prompt that failed before any call to a model, such as on a refused key, leaves the
		// next nothing to build on: going on would only wait out the pauses for the same failure.
		if (metrics.outcome === 'failed' && Object.keys(metrics.byAgent).length === 0) break;
	}

	const diff = changesSinceStart(workspace);
	writeFileSync(join(settings.folder, 'changes.diff'), diff);
	// The checks judge by the task's rules: a run that relaxed them gets them back, and fails.
	const configurationChanged = restoreConfiguration(workspace);
	// The checks see what the agent left, before the hidden tests are copied in.
	const checks = Object.fromEntries(
		checkNames.map(check => [check, runCheck(workspace, check).passed]),
	) as Record<CheckName, boolean>;
	const hidden = runHidden(task, workspace, settings.folder);
	const forbidden = forbiddenMatches(workspace, task.forbidden);
	const mutants = runMutants(task, workspace);
	const completed =
		prompts.length === task.prompts.length &&
		prompts.every(({ metrics }) => metrics.outcome === 'completed');
	// What the code left is worth, whatever happened to the prompts that left it.
	const codePasses =
		(hidden === undefined || hidden.passed === hidden.total) &&
		Object.values(checks).every(Boolean) &&
		forbidden.length === 0 &&
		configurationChanged.length === 0;
	const passed = completed && codePasses;
	const last = prompts.at(-1)?.response;
	const approvedAll =
		last?.phases !== undefined &&
		last.phases.length > 0 &&
		last.phases.every(phase => phase.status === 'approved');

	let quality: TaskResult['quality'];
	if (task.rubric !== undefined && settings.judges.length > 0) {
		const request = task.prompts.map(file => taskFile(task, file)).join('\n\nThen:\n\n');
		const rubric = itemsOf(taskFile(task, task.rubric));
		const judged = await gradeRubric(request, rubric, diff, settings.judges);
		quality = { score: meanScore(judged, rubric), judges: judged };
	}

	return {
		kind: 'task',
		prompts,
		cost: prompts.reduce<number | undefined>(
			(sum, { metrics }) =>
				sum === undefined || metrics.cost === undefined ? undefined : sum + metrics.cost,
			0,
		),
		...(hidden ? { hidden } : {}),
		checks,
		forbidden,
		configurationChanged,
		...(mutants ? { mutants } : {}),
		falseApproval: approvedAll && !codePasses,
		completed,
		passed,
		...(quality ? { quality } : {}),
		workspace,
	};
}

/** The result of one run of a `plan` task. */
export interface PlanResult {
	kind: 'plan';
	metrics: RunMetrics;
	seconds: number;
	/** The plan the orchestrator asked to carry out, as the user would have read it. */
	plan?: string;
	/** Of the checklist's items, the share the judges found covered, on average. */
	coverage?: number;
	judges: Judged<PlanVerdict>[];
	workspace: string;
}

const planQuestion = 'Carry out this plan?';

/**
 * Runs the orchestrator on the task's prompt and stops it when it asks to carry out its plan, so
 * only the planner, and the explorers it sends, work. Any other question gets an answer that
 * leaves the decision to the agent.
 */
export async function runPlan(task: Task, settings: RunSettings): Promise<PlanResult> {
	const workspace = prepareWorkspace(task);
	let plan: string | undefined;
	const ask: Asker = questions =>
		questions.map(({ question }) => {
			if (!question.startsWith(planQuestion)) {
				return 'Decide yourself: the request says everything there is to say.';
			}
			plan = question.slice(planQuestion.length).trim();
			return 'Stop';
		});
	const agent = await createLLMOrchestrator({
		...roleOptions(settings),
		workspace: {
			roots: [{ path: workspace, access: 'write' }],
			stateDirectory: stateDirectoryOf(workspace),
		},
		commands: taskCommands(),
		autoApprove: true,
	});
	const request = taskFile(task, task.prompts[0] ?? '');
	const recorder = new Recorder(join(settings.folder, 'record-1.jsonl'));
	const started = Date.now();
	try {
		await agent.run(request, {
			signal: AbortSignal.timeout(30 * 60_000),
			complexity: task.complexities[0],
			ask,
			onRecord: recorder.take,
		});
	} catch {
		// The record's end says how the run failed.
	}
	const seconds = (Date.now() - started) / 1000;
	const metrics = metricsOf(recorder.entries, modelsOf(settings));
	const checklist = itemsOf(taskFile(task, task.checklist ?? ''));
	const judged =
		plan === undefined || settings.judges.length === 0
			? []
			: await gradePlan(request, checklist, plan, settings.judges);
	const answered = judged.flatMap(each => ('verdict' in each ? [each.verdict] : []));
	const coverage =
		answered.length === 0
			? undefined
			: answered.reduce((sum, verdict) => sum + planCoverage(verdict, checklist), 0) /
				answered.length;
	if (plan !== undefined) writeFileSync(join(settings.folder, 'plan.md'), plan);
	return {
		kind: 'plan',
		metrics,
		seconds,
		...(plan === undefined ? {} : { plan }),
		...(coverage === undefined ? {} : { coverage }),
		judges: judged,
		workspace,
	};
}

/** How the reviewer judged one known change. */
export interface ReviewCaseResult {
	name: string;
	expected: 'approved' | 'rejected';
	/** What it answered: a decision, or `none` when no decision could be read. */
	decision: 'approved' | 'rejected' | 'replan' | 'none';
	feedback?: string;
	/** For a change with a bug it rejected: whether the judges found the bug in its feedback. */
	found?: { judges: Judged<FeedbackVerdict>[]; agreed: boolean | undefined };
	/** Its decision matched, and for a bug, its feedback named it. */
	correct: boolean;
	metrics: RunMetrics;
	seconds: number;
}

/** The result of one run of a `review` task. */
export interface ReviewResult {
	kind: 'review';
	cases: ReviewCaseResult[];
	/** Changes with a bug the reviewer rejected for that bug, of those with one. */
	recall: number;
	/**
	 * Correct changes the reviewer rejected, of those without a bug. A reviewer that failed, or
	 * gave no decision, raised no alarm: that case fails the run, as `completed` shows.
	 */
	falseAlarms: number;
	/** The reviewer finished every case without failing. */
	completed: boolean;
	cost: number | undefined;
}

/** The harness's own verdict on each check, as the orchestrator gives it to the reviewer. */
function verificationOf(workspace: string, checks: readonly CheckName[]): Verification {
	const results = checks.map(command => {
		const run = runCheck(workspace, command);
		return {
			command,
			status: run.passed ? ('passed' as const) : ('failed' as const),
			how: run.passed ? 'exited with code 0' : 'exited with an error',
			output: run.output,
		};
	});
	return { met: results.every(result => result.status === 'passed'), checks: results };
}

const decisionOf = (
	text: string,
): { decision: ReviewCaseResult['decision']; feedback?: string } => {
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start === -1 || end < start) return { decision: 'none' };
	try {
		const parsed = JSON.parse(text.slice(start, end + 1)) as {
			decision?: unknown;
			feedback?: unknown;
		};
		const decision =
			parsed.decision === 'approved' ||
			parsed.decision === 'rejected' ||
			parsed.decision === 'replan'
				? parsed.decision
				: 'none';
		return typeof parsed.feedback === 'string'
			? { decision, feedback: parsed.feedback }
			: { decision };
	} catch {
		return { decision: 'none' };
	}
};

/**
 * Has the reviewer of `profile` review each known change: the reviewer `createLLMOrchestrator`
 * builds, its model, instructions, tools and explorers included, sent the prompt a phase's review
 * sends, with the harness's own checks. Its `showChanges` finds nothing, since the change was not
 * made through the harness; the prompt carries its diff, as a run's review does.
 */
export async function runReview(task: Task, settings: RunSettings): Promise<ReviewResult> {
	const review = task.review;
	if (review === undefined) throw new Error(`${task.name} is not a review task`);
	const { provider, model } = rolesOf(settings).reviewer;
	// Run alone, the reviewer's events name no role: its own steps, and its explorers'.
	const models: AgentModels = {
		agent: pricedModel(model, settings.cacheLifetimes?.reviewer),
		'agent/explorer': explorerModels[provider],
	};
	const request = taskFile(task, task.prompts[0] ?? '');
	const cases: ReviewCaseResult[] = [];
	for (const [name, known] of Object.entries(review.cases)) {
		const workspace = prepareWorkspace(task);
		applyOverlay(task, workspace, known.change);
		const diff = changesSinceStart(workspace);
		const verification = verificationOf(workspace, task.checks);
		const orchestrator = await createLLMOrchestrator({
			...roleOptions(settings),
			workspace: {
				roots: [{ path: workspace, access: 'write' }],
				stateDirectory: stateDirectoryOf(workspace),
			},
			commands: taskCommands(),
		});
		const reviewer = orchestratorRolesOf(orchestrator).reviewer;
		// A role inside the orchestrator keeps no record of its own: its narration is the record.
		const recorder = new Recorder(join(settings.folder, `record-${name}.jsonl`));
		const started = Date.now();
		let answer = '';
		try {
			const response = await reviewer.run(
				reviewerPrompt(request, {
					plan: review.plan,
					at: 0,
					done: [],
					summary: review.summary,
					verification,
					diff,
				}),
				{
					signal: AbortSignal.timeout(20 * 60_000),
					complexity: task.complexities[0],
					onProgress: event => {
						recorder.take({ version: 2, type: 'progress', event });
					},
				},
			);
			answer = response.response;
			// The run's end, as a recording agent would write it: the case's metrics read its outcome there.
			recorder.take({ version: 2, type: 'end', outcome: 'completed', response });
		} catch (error) {
			recorder.take({
				version: 2,
				type: 'end',
				outcome: 'failed',
				failure: recordedFailureOf(error),
			});
		}
		const { decision, feedback } = decisionOf(answer);
		let found: ReviewCaseResult['found'];
		if (
			known.key !== undefined &&
			decision === 'rejected' &&
			feedback !== undefined &&
			settings.judges.length > 0
		) {
			const judged = await gradeFeedback(known.key, feedback, settings.judges);
			const votes = judged.flatMap(each => ('verdict' in each ? [each.verdict.found] : []));
			found = { judges: judged, agreed: votes.length === 0 ? undefined : votes.every(Boolean) };
		}
		// Without judges, a rejection counts; with them, only one every answering judge says names
		// the bug, and none when no judge answered.
		const named = settings.judges.length === 0 || found?.agreed === true;
		const correct =
			known.expected === 'approved' ? decision === 'approved' : decision === 'rejected' && named;
		cases.push({
			name,
			expected: known.expected,
			decision,
			...(feedback === undefined ? {} : { feedback }),
			...(found ? { found } : {}),
			correct,
			metrics: metricsOf(recorder.entries, models),
			seconds: (Date.now() - started) / 1000,
		});
		removeWorkspace(workspace);
	}
	const bugs = cases.filter(result => result.expected === 'rejected');
	const clean = cases.filter(result => result.expected === 'approved');
	return {
		kind: 'review',
		cases,
		recall: bugs.length === 0 ? 1 : bugs.filter(result => result.correct).length / bugs.length,
		falseAlarms:
			clean.length === 0
				? 0
				: clean.filter(result => result.decision === 'rejected').length / clean.length,
		completed: cases.every(result => result.metrics.outcome === 'completed'),
		cost: cases.reduce<number | undefined>(
			(sum, result) =>
				sum === undefined || result.metrics.cost === undefined
					? undefined
					: sum + result.metrics.cost,
			0,
		),
	};
}

/** Makes a folder for a run's files. */
export function runFolder(root: string, task: string, run: number): string {
	const folder = join(root, task, `run-${String(run)}`);
	mkdirSync(folder, { recursive: true });
	return folder;
}
