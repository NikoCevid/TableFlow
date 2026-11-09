'use client';

import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { FloorPlanEditor } from '../../../../../../components/floor-plan/floor-plan-editor.tsx';

/**
 * The floor plan editor of one venue (A-183), a tab of the platform's
 * workspace: only for the platform administrator (the workspace checks it, and
 * the API refuses anyone else anyway).
 */
export default function PlatformFloorPlansPage() {
  const { venueId } = useAdmin();
  return (
    <div className="ws-floor-plan">
      <FloorPlanEditor venueId={venueId} />
    </div>
  );
}
