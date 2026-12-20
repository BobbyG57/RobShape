import type { SketchEntity, Vec2 } from '../model/document';
export declare function arcInfo(e: SketchEntity): { r: number; a0: number; a1: number };
export declare function arcPoint(e: SketchEntity, k: number): Vec2;
export declare function inSweep(e: SketchEntity, a: number): boolean;
export declare function splineBeziers(pts: Vec2[]): [Vec2, Vec2, Vec2, Vec2][];
export declare function sampleEntity(e: SketchEntity, density?: number): Vec2[];
export declare function entityEnds(e: SketchEntity): [Vec2, Vec2] | null;
export declare function fitEdge(pts: Vec2[]): Pick<SketchEntity, 't' | 'p' | 'c' | 'r' | 'pts'> | null;
