/*!
 * The checks in this folder are a TypeScript port of schematic_check.py and hierarchy_check.py
 * of altium-mcp, https://github.com/coffeenmusic/altium-mcp (commit a9bcfc1), under this license:
 *
 * MIT License
 *
 * Copyright (c) 2025 Siddharth Ahuja
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { Pt } from '../geometry.ts'

export const SEVERITIES = ['error', 'warning', 'info'] as const
export type Severity = (typeof SEVERITIES)[number]

/** Drafting rules, most important first. Only the first two can mean a missing connection. */
export const DRAFTING_RULES = {
  label_off_wire: 'Net label touches nothing',
  dangling_wire: 'Wire end connects to nothing',
  pin_tap: 'Wire branches at a pin',
  label_not_at_end: 'Net label away from the wire end',
  label_justification: 'Net label runs off its wire',
  label_orientation: 'Net label turned against its wire',
  pin_off_grid: 'Pins slightly off the grid',
  slanted_wire: 'Wire slightly slanted',
  wire_through_body: 'Wire crosses a component',
  sheet_entry_margin: 'First sheet entry too low',
  sheet_symbol_text: 'Sheet symbol text not above it',
  text_overlap: 'Text overlaps something',
} as const

export const HIERARCHY_RULES = {
  sheet_symbol_without_file: 'Sheet symbol without a file',
  child_sheet_missing: 'Child sheet not found',
  child_sheet_ambiguous: 'Several sheets with that name',
  child_not_in_project: 'Child sheet not in the project',
  probable_pair: 'Entry and port with different names',
  harness_type_mismatch: 'Harness types of entry and port differ',
  harness_conflict: 'Harness type defined twice',
  harness_type_undefined: 'Harness type without a definition',
  signal_harness_untyped: 'Signal harness without a type',
  signal_harness_type_conflict: 'Signal harness joins two types',
  entry_without_port: 'Sheet entry without a port',
  port_without_entry: 'Port without a sheet entry',
  entry_unwired: 'Sheet entry not connected',
  duplicate_entry: 'Sheet entry repeated',
  name_case: 'Names differ in case',
  io_mismatch: 'I/O types of entry and port differ',
  io_unspecified: 'I/O type missing on one side',
  entry_matches_power_port: 'Sheet entry named like a power port',
  device_sheet_not_local: 'Device sheet not on this computer',
  harness_order: 'Harness entries in another order',
  sheet_not_in_hierarchy: 'Sheet without a sheet symbol',
  top_sheet_ports: 'Ports on the top sheet',
} as const

export type DraftingRule = keyof typeof DRAFTING_RULES
export type HierarchyRule = keyof typeof HIERARCHY_RULES
export type Rule = DraftingRule | HierarchyRule
export const RULE_TITLES: Record<Rule, string> = { ...HIERARCHY_RULES, ...DRAFTING_RULES }

export interface Issue {
  rule: Rule
  severity: Severity
  message: string
  /** What to change, with positions as Altium shows them. */
  fix?: string
  /** Index of the sheet; missing when the whole project is meant. */
  sheet?: number
  /** Where to look, in sheet units. */
  at?: Pt
  component?: string
}

export const countRules = (issues: Issue[]) => {
  const counts: Partial<Record<Rule, number>> = {}
  for (const { rule } of issues) counts[rule] = (counts[rule] ?? 0) + 1
  return counts
}
