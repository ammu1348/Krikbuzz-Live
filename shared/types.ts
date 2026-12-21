export type Role = "fan" | "admin";

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  role: Role;
}

export interface BallEvent {
  type: "ball";
  seq: number;
  matchId: string;
  gameNo: number;
  innings: number;
  over: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  commentary: string | null;
  commentarySource: "ai" | "template" | "pending";
}
