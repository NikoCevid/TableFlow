import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ApiMetrics } from '../src/infra/metrics/metrics.ts';
import { WorkerMetrics } from '../../worker/src/metrics.ts';
import type { WorkerDb } from '../../worker/src/db.ts';

/**
 * The alert rules (infrastructure/observability/alerts.yml) only work if the
 * metrics they name exist and the runbooks they point to are there. This
 * catches a renamed metric or a moved runbook before an alert silently never
 * fires.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));

interface Rule {
  readonly alert: string;
  readonly expr: string;
  readonly labels: { readonly severity: string };
  readonly annotations: { readonly summary: string; readonly runbook: string };
}

const rules = (
  parse(readFileSync(`${root}infrastructure/observability/alerts.yml`, 'utf8')) as {
    groups: { name: string; rules: Rule[] }[];
  }
).groups.flatMap((group) => group.rules);

async function knownMetrics(): Promise<Set<string>> {
  const names = new Set<string>(['up']);
  const api = new ApiMetrics();
  const unreachable = {
    backlog: () => Promise.reject(new Error('not connected')),
    operationalStats: () => Promise.reject(new Error('not connected')),
  } as unknown as WorkerDb;
  const worker = new WorkerMetrics(unreachable, () => undefined);
  for (const registry of [api.registry, worker.registry]) {
    for (const metric of await registry.getMetricsAsJSON()) {
      names.add(metric.name);
      if (metric.type === 'histogram') {
        for (const suffix of ['_bucket', '_count', '_sum']) names.add(`${metric.name}${suffix}`);
      }
    }
  }
  return names;
}

describe('alert rules', () => {
  it('there are rules, each with a severity, a summary and a runbook', () => {
    expect(rules.length).toBeGreaterThanOrEqual(10);
    for (const rule of rules) {
      expect(['page', 'ticket']).toContain(rule.labels.severity);
      expect(rule.annotations.summary.length).toBeGreaterThan(10);
      expect(existsSync(`${root}${rule.annotations.runbook}`), rule.annotations.runbook).toBe(true);
    }
    expect(new Set(rules.map((rule) => rule.alert)).size).toBe(rules.length);
  });

  it('every metric an alert uses is exported by the API or the worker', async () => {
    const known = await knownMetrics();
    for (const rule of rules) {
      const used = [...rule.expr.matchAll(/\b(tableflow_[a-z_]+|up)\b(?=\s*[{[)\s]|$)/g)].map(
        (match) => match[1] ?? '',
      );
      expect(used.length, rule.alert).toBeGreaterThan(0);
      for (const name of used) expect(known.has(name), `${rule.alert}: ${name}`).toBe(true);
    }
  });
});
