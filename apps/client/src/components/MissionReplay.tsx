import React from 'react';

export interface MissionReplayProps {
  missionId: string;
  /** Jump to a task in Review. */
  onOpenTask?: (taskId: string) => void;
}

export const MissionReplay: React.FC<MissionReplayProps> = () => <div />;
