import React, { useEffect, useState } from 'react';

// Proof-of-concept onboarding guide for PHMC Coroners. Text is intentionally
// kept in one exported array so the final wording can be dropped in without
// touching the modal layout.
export const CORONERS_GUIDE_STEPS = [
  {
    id: 'scene-safety',
    phase: 'Scene handling',
    title: 'Secure the scene & check in',
    summary: 'Before touching the body, confirm the scene is safe and speak with the officer in charge.',
    points: [
      'Confirm with the requesting officer that the scene is safe and which agency is in command.',
      'Note the officer\u2019s name, badge/SN and agency for the report.',
      'Ask PD to hold the scene and keep bystanders back until you have documented the body.',
      'If the scene is still active or hazardous (fire, traffic, armed suspect), wait for PD clearance before approaching.',
    ],
    tip: 'Injuries, body position and belongings are easiest to document before anyone moves the decedent.',
  },
  {
    id: 'document-decedent',
    phase: 'Scene handling',
    title: 'Examine & document the decedent',
    summary: 'Record what you see in place, before the body is moved or bagged.',
    points: [
      'Confirm identity from an ID card or the requesting officer; note the decedent\u2019s full name and OOC name.',
      'Note body position, clothing, visible injuries, medical equipment and surroundings.',
      'Record an estimated time of death and any obvious signs (lividity, rigor, temperature).',
      'Photograph the scene: wide shots first, then close-ups of injuries and anything relevant nearby.',
    ],
    tip: 'Use the Scene Photos field on the Coroner Report \u2014 photos should be clear, in-game screenshots.',
  },
  {
    id: 'evidence-statements',
    phase: 'Scene handling',
    title: 'Collect evidence & statements',
    summary: 'Gather the facts you will rely on, and track anything you take.',
    points: [
      'Ask the officer what happened: call details, what was found, any suspects or witnesses.',
      'Write down witness names and what they said \u2014 keep quotes separate from your own observations.',
      'If you collect items, log each one and where it came from. Use the Evidence Locker when applicable.',
      'Leave ballistics, weapons and suspicious items to PD unless they release them to PHMC.',
    ],
    tip: 'If you take an item, write it down immediately \u2014 an unlogged item is a lost item.',
  },
  {
    id: 'draft-report',
    phase: 'Paperwork',
    title: 'Draft the Coroner Report',
    summary: 'Turn your notes into a clear, factual report.',
    points: [
      'Fill in the scene details, decedent identification, place of death and cause/manner fields.',
      'Write the synopsis in plain past tense: who, what, when, where, and what you observed.',
      'Separate facts from opinions. If something is unconfirmed, say so.',
      'Add Scene Photos and the Morgue Screen if available; list Evidence Locker items if used.',
      'Read it back: names, badge/SN, dates and times must match your notes.',
    ],
    tip: 'A good synopsis lets someone who was not there understand exactly what you found.',
  },
  {
    id: 'file-forms',
    phase: 'Paperwork',
    title: 'File the right forms',
    summary: 'Each form covers a different part of the chain \u2014 save and queue only what the scene needs.',
    points: [
      'Coroner Report \u2014 the main death investigation report for the scene and decedent.',
      'Coroner Email \u2014 sends the condensed report to the requesting agency; keep auto-deploy on unless told otherwise.',
      'Death Record \u2014 the morgue intake record and identity log for the decedent.',
      'Autopsy \u2014 only when an autopsy is required; follow the Autopsy Guidelines and request rules.',
      'Mass Fatality \u2014 use when there are multiple decedents in one incident.',
    ],
    tip: 'Save & Queue files the paperwork automatically when auto-deploy is on. Check the Preview tab before submitting.',
  },
  {
    id: 'final-check',
    phase: 'Quick check',
    title: 'Before you close the call',
    summary: 'Run through this checklist so nothing is missed before the report is filed.',
    checklist: [
      'Decedent identified \u2014 name and OOC name match the Coroner Report and Death Record.',
      'Body position, injuries and scene photos documented.',
      'Synopsis written in plain, factual past tense.',
      'Cause and manner entered (or marked pending if awaiting the ME).',
      'Evidence logged; Evidence Locker field completed if used.',
      'Requesting officer\u2019s name, badge/SN and agency recorded.',
      'Correct forms saved and queued (report, death record and email as needed).',
      'Follow-up notes passed to the team / next of kin where required.',
    ],
    tip: 'Something unclear on scene? Note it in the report and ask a senior Coroner or ME before filing.',
  },
];

export default function CoronersReportsGuideModal({ show, onClose }) {
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (show) setStep(0);
  }, [show]);

  useEffect(() => {
    if (!show) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [show, onClose]);

  if (!show) return null;
  const safeStep = Math.min(Math.max(0, step), CORONERS_GUIDE_STEPS.length - 1);
  const current = CORONERS_GUIDE_STEPS[safeStep];
  if (!current) return null;
  const last = safeStep === CORONERS_GUIDE_STEPS.length - 1;

  return (
    <div className="coroner-guide-overlay" role="presentation" onClick={onClose}>
      <div
        className="coroner-guide-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="coroners-guide-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="coroner-guide-head">
          <div>
            <div className="coroner-guide-kicker">
              <i className="fas fa-book-open" /> Coroner&apos;s Office &middot; Draft Guide
            </div>
            <h2 id="coroners-guide-title">Coroners Reports Guide</h2>
          </div>
          <button type="button" className="coroner-guide-x" onClick={onClose} aria-label="Close guide">&#10005;</button>
        </div>

        <div className="coroner-guide-progress" role="tablist" aria-label="Guide steps">
          {CORONERS_GUIDE_STEPS.map((s, i) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={i === safeStep}
              aria-label={`Step ${i + 1}: ${s.title}`}
              title={`${i + 1}. ${s.title}`}
              className={`coroner-guide-seg${i === safeStep ? ' active' : ''}${i < safeStep ? ' done' : ''}`}
              onClick={() => setStep(i)}
            />
          ))}
        </div>

        <div className="coroner-guide-body">
          <div className="coroner-guide-phase">{current.phase}</div>
          <h3>{current.title}</h3>
          <p className="coroner-guide-summary">{current.summary}</p>

          {Array.isArray(current.points) && current.points.length > 0 && (
            <ul className="coroner-guide-points">
              {current.points.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}

          {Array.isArray(current.checklist) && current.checklist.length > 0 && (
            <ul className="coroner-guide-checklist">
              {current.checklist.map((item) => (
                <li key={item}><i className="fas fa-check-square" aria-hidden="true" /> <span>{item}</span></li>
              ))}
            </ul>
          )}

          {current.tip && (
            <div className="coroner-guide-tip">
              <i className="fas fa-lightbulb" aria-hidden="true" />
              <span><strong>Tip:</strong> {current.tip}</span>
            </div>
          )}
        </div>

        <div className="coroner-guide-foot">
          <span className="coroner-guide-count">
            Step {safeStep + 1} of {CORONERS_GUIDE_STEPS.length} &middot; Draft content
          </span>
          <div className="coroner-guide-nav">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={safeStep === 0}
              onClick={() => setStep((s) => Math.max(0, s - 1))}
            >
              &larr; Back
            </button>
            {last ? (
              <button type="button" className="btn btn-primary" onClick={onClose}>Got it</button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setStep((s) => Math.min(CORONERS_GUIDE_STEPS.length - 1, s + 1))}
              >
                Next &rarr;
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
