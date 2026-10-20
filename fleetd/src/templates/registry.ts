// Template registry (STEP-1-PLAN.md §2.4 "Traversal", §3 Item 4 "4a"; DESIGN §4 Templates, §8).
//
// Wraps validateTemplates' result (or a config's already-validated `templates` map with no errors);
// it does no validation of its own. snapshot(name) is the definition stored on the pipeline at
// instantiation (`template_def` TEXT column, §2.3): a deep copy, independent of the registry and of
// the def passed in, so a later file edit (a new registry) never changes a running pipeline.

import type { TemplateDef } from '../config/types.ts';

export interface RegistrySet {
	accepted: ReadonlyMap<string, TemplateDef>;
	errors?: readonly { name: string; reason: string }[];
}

export class TemplateRegistry {
	private readonly accepted: Map<string, TemplateDef>;
	readonly errors: readonly { name: string; reason: string }[];

	constructor(set: RegistrySet) {
		this.accepted = new Map(set.accepted);
		this.errors = set.errors ?? [];
	}

	get(name: string): TemplateDef | undefined {
		return this.accepted.get(name);
	}

	/** The accepted names, sorted. */
	names(): string[] {
		return [...this.accepted.keys()].sort();
	}

	/** A deep copy of the accepted def, or undefined for an unknown name. */
	snapshot(name: string): TemplateDef | undefined {
		const def = this.accepted.get(name);
		return def === undefined ? undefined : structuredClone(def);
	}
}
