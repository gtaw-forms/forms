import { describe, it, expect } from 'vitest';
import { CORONERS_GUIDE_STEPS } from '../src/components/ui-new/CoronersReportsGuideModal';

describe('Coroners Reports Guide (POC)', () => {
  it('has unique ids and required fields on every step', () => {
    expect(CORONERS_GUIDE_STEPS.length).toBeGreaterThan(0);
    const ids = new Set();
    for (const step of CORONERS_GUIDE_STEPS) {
      expect(step.id).toBeTruthy();
      expect(ids.has(step.id)).toBe(false);
      ids.add(step.id);
      expect(step.phase).toBeTruthy();
      expect(step.title).toBeTruthy();
      expect(step.summary).toBeTruthy();
      const hasPoints = Array.isArray(step.points) && step.points.length > 0;
      const hasChecklist = Array.isArray(step.checklist) && step.checklist.length > 0;
      expect(hasPoints || hasChecklist).toBe(true);
    }
  });

  it('covers scene handling, paperwork drafting and the final checklist', () => {
    const phases = CORONERS_GUIDE_STEPS.map((s) => s.phase);
    expect(phases).toContain('Scene handling');
    expect(phases).toContain('Paperwork');
    expect(CORONERS_GUIDE_STEPS.some((s) => Array.isArray(s.checklist) && s.checklist.length > 0)).toBe(true);
  });
});
