"use client";

import { useState } from 'react';
import type { InferenceSource } from '@/app/lib/editor/inference-inspector-client';
import { InferenceInspector } from './InferenceInspector';

/** The way to the prompts, thinking and answers behind an AI annotation. Works while the model is running. */
export function AnnotationInference({ source, annotationText }: { source: InferenceSource; annotationText: string }) {
  // The inspector stays with its annotation when a newer one arrives behind it.
  const [inspected, setInspected] = useState<{ source: InferenceSource; text: string } | null>(null);
  return (
    <>
      <button type="button" onClick={() => setInspected({ source, text: annotationText })} title="The prompts, thinking and answers behind this annotation"
        className="rounded-lg border border-primary/50 px-3 py-1.5 text-sm text-primary hover:bg-primary/10">
        Inference Inspector
      </button>
      {inspected && <InferenceInspector source={inspected.source} annotationText={inspected.text} onClose={() => setInspected(null)} />}
    </>
  );
}
