// emit
// - didSelectStep
// - wantMoveStep
// - didMoveStep
// - wantStartCreatingLink
// - didCreatLink
// - wantMoveLink
// - didMoveLink
// fc
// - setState
// - getState
// - setSelectedStep
// - setCameraZoom
// - setCameraPosition

import { SequenceFileUtils } from "../../common/sequence";
import { deepEqual } from "../../common/utils/deep-equal";
import SequenceChecker, { type SequenceError } from "./sequence-check";
import SequenceDetails from "./sequence-details";
import SequenceErrorBox from "./sequence-errorbox";
import './sequence.css';

import templateSequence from './sequence.html';

type StepType = 'start' | 'gui' | 'script' | 'condition' | 'sequence' | 'end';
type StepHandle = 'top' | 'right' | 'bottom';

interface Point {
  x: number;
  y: number;
}

/**
 * ```
 *  p1 --------------
 *  |               |
 *   ---------------p2
 * ```
 */
class Rectangle {
  private static DEFAULT_WIDTH: number = 200;
  private static DEFAULT_HEIGHT: number = 50;

  public p1: Point = { x: 0, y: 0 };
  public p2: Point = { x: 0, y: 0 };

  public center: Point;
  public width: number;
  public height: number;

  public constructor(center: Point, width: number = Rectangle.DEFAULT_WIDTH, height: number = Rectangle.DEFAULT_HEIGHT) {
    this.center = center;
    this.width = width;
    this.height = height;
    this.recalculate();
  }

  public recalculate() {
    this.p1 = { x: this.center.x - this.width * 0.5, y: this.center.y - this.height * 0.5 };
    this.p2 = { x: this.center.x + this.width * 0.5, y: this.center.y + this.height * 0.5 };
  }
}

interface CanvasStepParameters {
  file?: string;
  language?: 'r' | 'python';
  code?: string;
  target?: number;
  targetOnFalse?: number;
}

export class CanvasStep {
  private static HANDLE_RADIUS: number = 10;

  public id: number;
  public rectangle: Rectangle;
  public type: StepType;
  public customId: string;
  public customName: string;
  public parameters: CanvasStepParameters;

  public constructor(id: number, center: Point, type: StepType, customId: string, customName: string, params: CanvasStepParameters) {
    this.id = id;
    this.rectangle = new Rectangle(center);
    this.type = type;
    this.customId = customId;
    this.customName = customName;
    this.parameters = structuredClone(params);
  }

  public setPosition(point: Point): void {
    this.rectangle.center = point;
    this.rectangle.recalculate();
  }

  /**
   * Return world position of a step handle.
   */
  public getHandlePosition(handle: StepHandle): Point {
    if (handle === 'top') {
      return { x: this.rectangle.center.x, y: this.rectangle.p1.y };
    }
    else if (handle === 'bottom') {
      return { x: this.rectangle.center.x, y: this.rectangle.p2.y };
    }
    else if (handle === 'right') {
      return { x: this.rectangle.p2.x, y: this.rectangle.center.y };
    }
    return { x: 0, y: 0 };
  }

  public getElementOnPoint(point: Point): 'step' | StepHandle | null {
    // Handles (first because they are over the step)
    if (this.type === 'start') {
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('bottom'), CanvasStep.HANDLE_RADIUS)) {
        return 'bottom';
      }
    }
    else if (['gui', 'script'].includes(this.type)) {
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('top'), CanvasStep.HANDLE_RADIUS)) {
        return 'top';
      }
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('bottom'), CanvasStep.HANDLE_RADIUS)) {
        return 'bottom';
      }
    }
    else if (this.type === 'condition') {
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('top'), CanvasStep.HANDLE_RADIUS)) {
        return 'top';
      }
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('right'), CanvasStep.HANDLE_RADIUS)) {
        return 'right';
      }
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('bottom'), CanvasStep.HANDLE_RADIUS)) {
        return 'bottom';
      }
    }
    // Entering a sequence is definitive: no exit, like the end step
    else if (this.type === 'end' || this.type === 'sequence') {
      if (CanvasStep.isPointInCircle(point, this.getHandlePosition('top'), CanvasStep.HANDLE_RADIUS)) {
        return 'top';
      }
    }

    // Step
    if (point.x >= this.rectangle.p1.x && point.x <= this.rectangle.p2.x && point.y >= this.rectangle.p1.y && point.y <= this.rectangle.p2.y) {
      return 'step';
    }

    // Nothing
    return null;
  }

  private static isPointInCircle(point: Point, circleCenter: Point, circleRadius: number): boolean {
    const dx = point.x - circleCenter.x;
    const dy = point.y - circleCenter.y;
    const distanceSquared = dx * dx + dy * dy;
    return distanceSquared <= circleRadius * circleRadius;
  }
}

interface CanvasElement {
  step: CanvasStep;
  type: 'step' | 'handle';
  handle: StepHandle | null;
}

class SequenceEditor extends EventTarget {
  // State
  private steps: CanvasStep[] = [];

  // DOM pointers
  private parent: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private viewWidth: number = 0; // canvas size in CSS pixels (backing store is scaled by devicePixelRatio)
  private viewHeight: number = 0;

  // Camera
  private cameraZoom: number = 5;
  private cameraZoomFactor: number = 1;
  private cameraX: number = 0;
  private cameraY: number = 0;
  private pinchAccumulator: number = 0;
  private pinchLastTime: number = 0;

  // Various editor state
  private mouseState: 'idle' | 'cameraMove' | 'stepClick' | 'stepMove' | 'handleClick' | 'handleMove' = 'idle'; // down, moveCamera
  private mouseStartX: number = 0;
  private mouseStartY: number = 0;
  private mouseCurrentScreenPoint: Point | null = null;
  private selectedStep: CanvasStep | null = null;
  private selectedHandle: CanvasElement | null = null;
  private extraHighlightStep: CanvasStep | null = null;
  private dropWorldCoordinate: Point | null = null;

  // Design
  private colorGrid = window.getComputedStyle(document.body).getPropertyValue('--vscode-widget-border');
  private colorSelected = window.getComputedStyle(document.body).getPropertyValue('--vscode-foreground');
  private fontUI = window.getComputedStyle(document.body).getPropertyValue('--vscode-font-family');
  private fontColor = window.getComputedStyle(document.body).getPropertyValue('--vscode-foreground');
  private colorSteps: any;

  public constructor() {
    super();
    document.body.insertAdjacentHTML('afterbegin', templateSequence);
    setTimeout(() => {
      // Pointers
      this.parent = document.getElementById("sequence") as HTMLElement;
      this.canvas = document.getElementById("sequence-canvas") as HTMLCanvasElement;
      this.ctx = this.canvas.getContext("2d") as CanvasRenderingContext2D;

      // Tabs
      this.setTab('view');
      document.getElementById('sequence-sidebar-tabs')?.addEventListener('click', (event: MouseEvent) => {
        const button = (event.target as HTMLElement).closest('[data-tab]');
        if (button === null) {
          return;
        }
        this.setTab((button as HTMLElement).dataset.tab as any);
      });

      // Sub
      SequenceErrorBox.inject(document.querySelector('[data-tab-content="checks"]') as HTMLElement);
      SequenceErrorBox.addEventListener('showStep', (e: CustomEventInit<number>) => {
        const step = this.steps.find(s => s.id === e.detail);
        if (step) {
          this.selectedStep = step;
          SequenceDetails.showStep(step);
          this.setTab('props');
          this.setCameraZoom(5);
          this.setCameraPosition(step.rectangle.center);
          this.draw();
        }
      });
      SequenceDetails.inject(document.querySelector('[data-tab-content="props"]') as HTMLElement);
      SequenceDetails.addEventListener('change', (e: CustomEventInit<CanvasStep>) => {
        const step = this.steps.findIndex(s => s.id === e.detail?.id);
        if (e.detail && step >= 0) {
          this.steps[step] = e.detail;
          this.dataChanged();
          this.draw();
        }
      });
      SequenceDetails.addEventListener('delete', () => {
        this.deleteCurrentStep();
      });

      // Events
      window.addEventListener('keydown', this.onKeyDown.bind(this));
      window.addEventListener('resize', this.resize.bind(this));
      this.watchPixelRatio();
      document.getElementById('sequence-sidebar')?.addEventListener('click', this.onClickControls.bind(this));
      this.canvas.addEventListener('wheel', this.onMouseWheel.bind(this), { passive: false });
      document.getElementById('sequence-zoom')?.addEventListener('click', (e: MouseEvent) => {
        const button = (e.target as HTMLElement).closest('[data-zoom]') as HTMLElement | null;
        if (button) {
          this.zoomStep(button.dataset.zoom === 'in' ? 1 : -1);
        }
      });
      this.canvas.addEventListener('mousedown', this.onMouseDown.bind(this));
      this.canvas.addEventListener('mousemove', this.onMouseMove.bind(this));
      this.canvas.addEventListener('mouseup', this.onMouseUp.bind(this));
      this.canvas.addEventListener('mouseleave', this.onMouseLeave.bind(this));
      this.canvas.addEventListener('drop', this.onDrop.bind(this));
      this.canvas.addEventListener('dragover', this.onDragOver.bind(this));

      // DnD "Add" buttons
      document.querySelectorAll('[data-tab-content="view"] button').forEach((button) => {
        (button as HTMLElement).addEventListener('dragstart', (e: DragEvent) => {
          e.dataTransfer?.setData('text/plain', `create:${(e.target as HTMLElement).dataset.step}`);
        });
      });

      // Get colors
      this.colorSteps = {
        //start: window.getComputedStyle(document.body).getPropertyValue('--vscode-charts-red'),
        //script: window.getComputedStyle(document.body).getPropertyValue('--vscode-charts-green'),
        //gui: window.getComputedStyle(document.body).getPropertyValue('--vscode-charts-blue'),
        //condition: window.getComputedStyle(document.body).getPropertyValue('--vscode-charts-yellow'),
        //sequence: window.getComputedStyle(document.body).getPropertyValue('--vscode-charts-orange'),
        //end: window.getComputedStyle(document.body).getPropertyValue('--vscode-charts-red'),
        start: '#942d21ff',
        script: '#1f6d2dff',
        gui: '#20577cff',
        condition: '#661c66ff',
        sequence: '#9c3707ff',
        end: '#942d21ff'
      };

      // Draw
      this.resize();
    }, 1);
  }

  public setState(state: any) {
    // The state is the internal model, already read from the file by the
    // extension (SequenceFileUtils.sanitize). New untitled files have no steps.
    if (typeof state !== 'object' || state === null || !Array.isArray(state.steps) || state.steps.length === 0) {
      state = SequenceFileUtils.getDefaultFile();
    }

    // Analyse
    this.steps = [];
    for (let i: number = 0; i < state.steps.length; ++i) {
      const step: any = state.steps[i];
      this.steps.push(new CanvasStep(step.id, { x: step.x, y: step.y }, step.type, step.customId, step.customName, step.parameters));
    }
    this.setCameraPosition({ x: state.cameraX || 0, y: state.cameraY || 0 });
    this.setCameraZoom(state.cameraZoom || 6);
    this.draw();
    this.computeErrors();
  }

  public getState(): any {
    return {
      cameraX: this.cameraX,
      cameraY: this.cameraY,
      cameraZoom: this.cameraZoom,
      steps: this.steps.map((step: CanvasStep) => {
        return {
          id: step.id,
          type: step.type,
          x: step.rectangle.center.x,
          y: step.rectangle.center.y,
          customId: step.customId,
          customName: step.customName,
          parameters: {
            file: step.parameters.file,
            language: step.parameters.language,
            code: step.parameters.code,
            target: step.parameters.target,
            targetOnFalse: step.parameters.targetOnFalse
          }
        };
      })
    };
  }

  private setTab(tab: 'view' | 'props' | 'checks'): void {
    document.querySelectorAll('#sequence-sidebar-tabs [data-tab]').forEach((el: Element) => {
      if (!(el instanceof HTMLElement)) {
        return;
      }

      if (el.dataset.tab === tab) {
        el.classList.add('selected');
        (document.querySelector(`[data-tab-content="${el.dataset.tab}"]`) as HTMLElement).style.display = 'block';
      }
      else {
        el.classList.remove('selected');
        (document.querySelector(`[data-tab-content="${el.dataset.tab}"]`) as HTMLElement).style.display = 'none';
      }
    });
  }

  /**
   * Redraw the canvas when view was resized.
   */
  private resize(): void {
    if (this.canvas === null || this.parent === null) {
      return;
    }

    // Size the backing store in physical pixels so the canvas stays sharp on
    // HiDPI screens, while all drawing code keeps working in CSS pixels.
    const dpr = window.devicePixelRatio || 1;
    this.viewWidth = Math.max(0, this.parent.clientWidth - 300);
    this.viewHeight = this.parent.clientHeight;
    this.canvas.width = Math.round(this.viewWidth * dpr);
    this.canvas.height = Math.round(this.viewHeight * dpr);
    this.canvas.style.width = `${this.viewWidth}px`;
    this.canvas.style.height = `${this.viewHeight}px`;
    this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  /**
   * Re-run resize when devicePixelRatio changes (window moved to another
   * monitor, OS scaling or VS Code zoom changed).
   */
  private watchPixelRatio(): void {
    const media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    media.addEventListener('change', () => {
      this.resize();
      this.watchPixelRatio();
    }, { once: true });
  }

  /**
   * Transform x/y from world to screen position.
   */
  private worldToScreen(point: Point): Point {
    if (this.canvas === null) {
      return { x: 0, y: 0 };
    }
    return {
      x: (point.x - (((-1 * (this.viewWidth * 0.5)) / this.cameraZoomFactor) + this.cameraX)) * this.cameraZoomFactor,
      y: (point.y - (((-1 * (this.viewHeight * 0.5)) / this.cameraZoomFactor) + this.cameraY)) * this.cameraZoomFactor
    };
  }

  /**
   * Transform x/y from screen to world position.
   */
  private screenToWorld(point: Point): Point {
    if (this.canvas === null) {
      return { x: 0, y: 0 };
    }
    return {
      x: (((-1 * (this.viewWidth * 0.5)) / this.cameraZoomFactor) + this.cameraX) + (point.x / this.cameraZoomFactor),
      y: (((-1 * (this.viewHeight * 0.5)) / this.cameraZoomFactor) + this.cameraY) + (point.y / this.cameraZoomFactor)
    };
  }

  /**
   * Snap a point into the grid.
   */
  private snapWorldCoordinate(point: Point, snap: number = 50): Point {
    return {
      x: Math.round(point.x / snap) * snap,
      y: Math.round(point.y / snap) * snap
    };
  }

  /**
   * Set the camera zoom.
   */
  public setCameraZoom(zoom: number): void {
    this.cameraZoom = Math.min(7, Math.max(3, Math.round(zoom)));
    this.cameraZoomFactor = Math.pow(2, this.cameraZoom - 5);
    const zoomIn = document.querySelector('#sequence-zoom [data-zoom="in"]') as HTMLButtonElement | null;
    const zoomOut = document.querySelector('#sequence-zoom [data-zoom="out"]') as HTMLButtonElement | null;
    if (zoomIn && zoomOut) {
      zoomIn.disabled = this.cameraZoom >= 7;
      zoomOut.disabled = this.cameraZoom <= 3;
    }
  }

  /**
   * Zoom in (+1) or out (-1) by one level and redraw.
   */
  private zoomStep(direction: number): void {
    this.setCameraZoom(this.cameraZoom + direction);
    this.draw();
  }

  /**
   * Set the camera position
   */
  public setCameraPosition(point: Point): void {
    this.cameraX = point.x;
    this.cameraY = point.y;
  }

  /**
   * Completly draw the sequence.
   */
  private draw(): void {
    if (this.ctx === null || this.canvas === null) {
      return;
    }

    // Debug
    /*
    const center = this.screenToWorld(this.viewWidth * 0.5, this.viewHeight * 0.5);
    document.getElementById('debug-1').innerText = `Camera X/Y: ${Math.round(this.cameraX)}, ${Math.round(this.cameraY)}`;
    document.getElementById('debug-2').innerText = `Center (world): ${Math.round(center.x)}, ${Math.round(center.y)}`;
    document.getElementById('debug-3').innerText = `Zoom (zoomfactor): ${this.cameraZoom} ${Math.round(this.cameraZoomFactor * 10) / 10}`;
    const tl = this.screenToWorld(0, 0);
    document.getElementById('debug-4').innerText = `TOP L (world): ${Math.round(tl.x)}, ${Math.round(tl.y)}`;
    */

    // Clear
    this.ctx.clearRect(0, 0, this.viewWidth, this.viewHeight);

    // Draw grids
    this.drawGrid(this.colorGrid, 1, 50);
    this.drawGrid(this.colorGrid, 3, 250);

    // Steps
    this.drawSteps();

    // Connections
    this.drawConnections();

    // Current connection moving
    if (this.selectedHandle && this.mouseCurrentScreenPoint && this.mouseState === 'handleMove') {
      this.drawConnection(this.worldToScreen(this.selectedHandle.step.getHandlePosition(this.selectedHandle.handle as StepHandle)), this.mouseCurrentScreenPoint, 'selection');
      this.drawHandle(this.mouseCurrentScreenPoint, this.selectedHandle.handle === "top" ? 'end' : 'start');
    }
  }

  /**
   * Draw the grid of the sequence
   */
  private drawGrid(color: string, width: number, spacing: number): void {
    if (this.canvas === null || this.ctx === null) {
      return;
    }

    this.ctx.strokeStyle = color;
    this.ctx.lineWidth = width;
    this.ctx.beginPath();

    const bigGridSpace = spacing * this.cameraZoomFactor;
    const bigVerticalGrids = Math.ceil(this.viewWidth / bigGridSpace);
    const bigHorizontalGrids = Math.ceil(this.viewHeight / bigGridSpace);
    const coordWorld = this.screenToWorld({ x: 0, y: 0 });
    const coordSnaped = this.snapWorldCoordinate(coordWorld, 250);
    for (let i = 0; i < bigVerticalGrids; i++) {
      const x = this.worldToScreen({ x: Math.round(coordSnaped.x + (i * spacing)), y: 0 }).x;
      this.ctx.moveTo(x, 0);
      this.ctx.lineTo(x, this.viewHeight);
    }
    for (let i = 0; i < bigHorizontalGrids; i++) {
      const y = this.worldToScreen({ x: 0, y: Math.round(coordSnaped.y + (i * spacing)) }).y;
      this.ctx.moveTo(0, y);
      this.ctx.lineTo(this.viewWidth, y);
    }

    this.ctx.stroke();
  }

  /**
   * Draw steps.
   */
  private drawSteps(): void {
    this.steps.forEach((step: CanvasStep) => {
      this.drawStep(step);
    });
  }

  /**
   * Draw a single step.
   */
  private drawStep(step: CanvasStep): void {
    if (this.ctx === null) {
      return;
    }

    const coordCenter = this.worldToScreen(step.rectangle.center);
    const coordStart = this.worldToScreen(step.rectangle.p1);
    const coordEnd = this.worldToScreen(step.rectangle.p2);
    const maxWidth = coordEnd.x - (coordStart.x + 20);
    const spacingHalf = 8 * this.cameraZoomFactor;
    this.ctx.fillStyle = this.colorSteps[step.type];
    this.ctx.fillRect(coordStart.x, coordStart.y, coordEnd.x - coordStart.x, coordEnd.y - coordStart.y);

    // Name
    this.ctx.fillStyle = this.fontColor;
    this.ctx.font = `${15 * this.cameraZoomFactor}px ${this.fontUI}`;
    this.ctx.textAlign = 'center';
    this.ctx.textBaseline = 'middle';
    if (step.type === 'start') {
      this.ctx.fillText('Start', coordCenter.x, coordCenter.y, maxWidth);
    }
    else if (step.type === 'gui') {
      this.ctx.fillText(`(UI) ${step.customName || 'Unamed'}`, coordCenter.x, coordCenter.y - spacingHalf, maxWidth);
      this.ctx.fillText(step.parameters.file || '', coordCenter.x, coordCenter.y + spacingHalf, maxWidth);
    }
    else if (step.type === 'script') {
      this.ctx.fillText(`(Script) ${step.customName || 'Unamed'}`, coordCenter.x, coordCenter.y - spacingHalf, maxWidth);
      this.ctx.fillText(step.parameters.file || '', coordCenter.x, coordCenter.y + spacingHalf, maxWidth);
    }
    else if (step.type === 'condition') {
      this.ctx.fillText(`${step.parameters.language === 'python' ? 'Python' : 'R'} condition`, coordCenter.x, coordCenter.y - spacingHalf, maxWidth);
      this.ctx.fillText(step.parameters.code || '', coordCenter.x, coordCenter.y + spacingHalf, maxWidth);
    }
    else if (step.type === 'sequence') {
      this.ctx.fillText(`(Sequence) ${step.customName || 'Unamed'}`, coordCenter.x, coordCenter.y - spacingHalf, maxWidth);
      this.ctx.fillText(step.parameters.file || '', coordCenter.x, coordCenter.y + spacingHalf, maxWidth);
    }
    else if (step.type === 'end') {
      this.ctx.fillText('End', coordCenter.x, coordCenter.y, maxWidth);
    }

    // Special: condition true/false
    if (step.type === 'condition') {
      this.ctx.textAlign = 'left';
      this.ctx.fillText('True', coordCenter.x + 15, coordEnd.y + 15);
      this.ctx.fillText('False', coordEnd.x + 10, coordStart.y + 6);
    }

    // Points
    if (step.type === 'start') {
      this.drawHandle(this.worldToScreen(step.getHandlePosition('bottom')), 'start');
    }
    else if (step.type === 'gui') {
      this.drawHandle(this.worldToScreen(step.getHandlePosition('top')), 'end');
      this.drawHandle(this.worldToScreen(step.getHandlePosition('bottom')), 'start');
    }
    else if (step.type === 'script') {
      this.drawHandle(this.worldToScreen(step.getHandlePosition('top')), 'end');
      this.drawHandle(this.worldToScreen(step.getHandlePosition('bottom')), 'start');
    }
    else if (step.type === 'condition') {
      this.drawHandle(this.worldToScreen(step.getHandlePosition('top')), 'end');
      this.drawHandle(this.worldToScreen(step.getHandlePosition('bottom')), 'start');
      this.drawHandle(this.worldToScreen(step.getHandlePosition('right')), 'start');
    }
    else if (step.type === 'end' || step.type === 'sequence') {
      this.drawHandle(this.worldToScreen(step.getHandlePosition('top')), 'end');
    }

    // Current step
    if (this.selectedStep?.id === step.id) {
      this.ctx.strokeStyle = this.colorSelected;
      this.ctx.lineWidth = 2;
      this.ctx.strokeRect(coordStart.x, coordStart.y, coordEnd.x - coordStart.x, coordEnd.y - coordStart.y);
    }

    // Hightlighted step
    if (this.extraHighlightStep?.id === step.id) {
      this.ctx.strokeStyle = this.colorSelected;
      this.ctx.lineWidth = 4;
      this.ctx.strokeRect(coordStart.x, coordStart.y, coordEnd.x - coordStart.x, coordEnd.y - coordStart.y);
    }
  }

  /**
   * Draw step handles for connections.
   */
  private drawHandle(screenPoint: Point, type: 'start' | 'end'): void {
    if (this.ctx === null) {
      return;
    }

    this.ctx.strokeStyle = '#1abc9c';
    this.ctx.lineWidth = 3;
    this.ctx.fillStyle = type === 'start' ? this.fontColor : '#1abc9c';
    this.ctx.beginPath();
    this.ctx.arc(screenPoint.x, screenPoint.y, 10 * this.cameraZoomFactor, 0, 2 * Math.PI); // 10 radius
    this.ctx.fill();
    //if (type === 'start') {
    this.ctx.stroke();
    //}
  }

  /**
   * Draw connections between handles.
   */
  private drawConnections(): void {
    this.steps.forEach((step: CanvasStep) => {
      // Target
      // End and sequence steps have no exit
      const target = ['end', 'sequence'].includes(step.type) ? undefined : step.parameters.target;
      const targetOnFalse = step.parameters.targetOnFalse;
      if (typeof target === 'number') {
        const targetStep = this.steps.find((s: any) => s.id === target);
        if (targetStep) {
          this.drawConnection(this.worldToScreen(step.getHandlePosition('bottom')), this.worldToScreen(targetStep.getHandlePosition('top')));
        }
      }
      if (typeof targetOnFalse === 'number') {
        const targetStep = this.steps.find((s: any) => s.id === targetOnFalse);
        if (targetStep) {
          this.drawConnection(this.worldToScreen(step.getHandlePosition('right')), this.worldToScreen(targetStep.getHandlePosition('top')));
        }
      }
    });
  }

  /**
   * Draw a single connection.
   */
  private drawConnection(coordStartScreen: Point, coordEndScreen: Point, mode: 'selection' | 'state' = 'state'): void {
    if (this.ctx === null) {
      return;
    }

    this.ctx.strokeStyle = mode === 'state' ? this.fontColor : '#1abc9c';
    this.ctx.lineWidth = mode === 'state' ? 3 : 4;
    this.ctx.beginPath();
    this.ctx.moveTo(coordStartScreen.x, coordStartScreen.y);

    const dx = coordEndScreen.x - coordStartScreen.x;
    const dy = coordEndScreen.y - coordStartScreen.y;

    let cx1, cy1, cx2, cy2;
    /*if (Math.abs(dx) > Math.abs(dy)) {
      const offset = dx / 2;
      cx1 = coordStartScreen.x + offset;
      cy1 = coordStartScreen.y;
      cx2 = coordEndScreen.x - offset;
      cy2 = coordEndScreen.y;
    } else*/ {
      const offset = dy / 2;
      cx1 = coordStartScreen.x;
      cy1 = coordStartScreen.y + offset;
      cx2 = coordEndScreen.x;
      cy2 = coordEndScreen.y - offset;
    }

    this.ctx.bezierCurveTo(
      cx1, cy1, cx2, cy2,
      coordEndScreen.x, coordEndScreen.y);
    this.ctx.stroke();
  }

  private computeErrors() {
    const filesToCheck = SequenceChecker.getFilesToCheck(this.steps);
    this.dispatchEvent(new CustomEvent('CheckFiles', { detail: filesToCheck }));
  }

  public computeErrorsWithMissingFiles(fileResults: any[]) {
    const missingFiles: string[] = fileResults.filter(m => !m.exists).map(f => f.path);
    const errors: SequenceError[] = SequenceChecker.check(this.steps, missingFiles);
    SequenceErrorBox.showErrors(errors);
  }

  /**
   * Detect what is at world coordinate x/y. Can return {anchor: id} or {step: id}
   */
  private detectElementOnPosition(point: Point): CanvasElement | null {
    for (let i = 0; i < this.steps.length; ++i) {
      const step = this.steps[i];
      const r = this.steps[i].getElementOnPoint(point);
      if (r === 'step') {
        return { type: 'step', step, handle: null };
      }
      else if (r !== null) {
        return { type: 'handle', step, handle: r };
      }
    }
    return null;
  }

  private dataChanged() {
    this.dispatchEvent(new CustomEvent('OnDidChange'));
    this.computeErrors();
  }

  /**
   * Return the distance in pixels from the initial memorized click.
   */
  private distanceFromInitialClick(point: Point): number {
    return Math.sqrt(Math.pow(this.mouseStartX - point.x, 2) + Math.pow(this.mouseStartY - point.y, 2));
  }

  private onMouseWheel(e: WheelEvent): void {
    // Touchpad pinch is reported by Chromium as a wheel event with ctrlKey set
    // and small deltas: accumulate them so a pinch gesture changes zoom levels.
    if (e.ctrlKey) {
      e.preventDefault();
      const now = Date.now();
      if (now - this.pinchLastTime > 300) {
        this.pinchAccumulator = 0;
      }
      this.pinchLastTime = now;
      this.pinchAccumulator += e.deltaY;
      const threshold = 25;
      if (Math.abs(this.pinchAccumulator) >= threshold) {
        this.zoomStep(this.pinchAccumulator < 0 ? 1 : -1);
        this.pinchAccumulator = 0;
      }
      return;
    }
    this.setCameraZoom(this.cameraZoom + (e.deltaY * -0.01));
    this.draw();
  }

  private onMouseDown(e: MouseEvent): void {
    const worldClick = this.screenToWorld({ x: e.offsetX, y: e.offsetY });
    const element = this.detectElementOnPosition({ x: worldClick.x, y: worldClick.y });
    if (element !== null && element.type === 'step') {
      this.selectedStep = element.step;
      this.mouseState = 'stepClick';
      this.mouseStartX = e.offsetX;
      this.mouseStartY = e.offsetY;
      SequenceDetails.showStep(element.step);
      this.setTab('props');
      this.draw();
    }
    else if (element && element.type === 'handle' && element.handle !== 'top') {
      this.selectedHandle = element;
      this.mouseState = 'handleClick';
      this.mouseStartX = e.offsetX;
      this.mouseStartY = e.offsetY;

      // If a connection already exists in this handle, delete the current one
      if (element.handle === 'bottom') {
        element.step.parameters.target = undefined;
      }
      else if (element.handle === 'right') {
        element.step.parameters.targetOnFalse = undefined;
      }
    }
    else if (element && element.type === 'handle' && element.handle === 'top') {
      // Get the origin element (first only)
      const originElement = this.steps.find(el => el.parameters.target === element.step.id || el.parameters.targetOnFalse === element.step.id);
      if (originElement === undefined) {
        return;
      }

      // Remove current
      const handle: StepHandle = originElement.parameters.target === element.step.id ? 'bottom' : 'right';
      if (handle === 'bottom') {
        originElement.parameters.target = undefined;
      }
      else {
        originElement.parameters.targetOnFalse = undefined;
      }

      // Fake select
      this.selectedHandle = {
        handle: handle,
        step: originElement,
        type: 'handle'
      };
      this.mouseState = 'handleClick';
      this.mouseStartX = e.offsetX;
      this.mouseStartY = e.offsetY;
    }
    else if (element === null) {
      this.mouseState = 'cameraMove';
      //this.selectedStep = null;
      //SequenceDetails.showEmpty();
      this.draw();
    }
  }

  private onMouseMove(e: MouseEvent): void {
    if (this.mouseState === 'stepClick' && this.selectedStep !== null && this.distanceFromInitialClick({ x: e.offsetX, y: e.offsetY }) > 5) {
      this.mouseState = 'stepMove';
    }
    else if (this.selectedStep !== null && this.mouseState === 'stepMove') {
      const newCoord = this.screenToWorld({ x: e.offsetX, y: e.offsetY });
      this.selectedStep.setPosition(newCoord);
      this.draw();
    }
    else if (this.mouseState === 'handleClick' && this.selectedHandle !== null && this.distanceFromInitialClick({ x: e.offsetX, y: e.offsetY }) > 5) {
      this.mouseState = 'handleMove';
    }
    else if (this.selectedHandle !== null && this.mouseState === 'handleMove') {
      this.mouseCurrentScreenPoint = { x: e.offsetX, y: e.offsetY };
      const worldClick = this.screenToWorld({ x: e.offsetX, y: e.offsetY });
      const element = this.detectElementOnPosition({ x: worldClick.x, y: worldClick.y });
      this.extraHighlightStep = element && element.type === 'step' ? element.step : null;
      this.draw();
    }
    else if (this.mouseState === 'cameraMove') {
      this.cameraX -= (e.movementX / this.cameraZoomFactor);
      this.cameraY -= (e.movementY / this.cameraZoomFactor);
      this.draw();
    }
  }

  private onMouseUp(e: MouseEvent): void {
    if (this.selectedHandle !== null && this.mouseState === 'handleMove') {
      const el = this.detectElementOnPosition(this.screenToWorld({ x: e.offsetX, y: e.offsetY }));
      if (el && el.type === 'handle' && this.selectedHandle.step.id !== el.step.id) {
        // only valid handle connections are bottom-top and right-top
        if (el.handle === 'top' && this.selectedHandle.handle === 'bottom') {
          this.selectedHandle.step.parameters.target = el.step.id;
        }
        else if (el.handle === 'bottom' && this.selectedHandle.handle === 'top') {
          el.step.parameters.target = this.selectedHandle.step.id;
        }
        else if (el.handle === 'top' && this.selectedHandle.handle === 'right') {
          this.selectedHandle.step.parameters.targetOnFalse = el.step.id;
        }
        else if (el.handle === 'right' && this.selectedHandle.handle === 'top') {
          el.step.parameters.targetOnFalse = this.selectedHandle.step.id;
        }
      }
      else if (el && el.type === 'step' && this.selectedHandle.step.id !== el.step.id && (this.selectedHandle.handle === 'bottom' || this.selectedHandle.handle === 'right') && el.step.type !== 'start') {
        // Here user directly targeted a step
        if (this.selectedHandle.handle === 'bottom') {
          this.selectedHandle.step.parameters.target = el.step.id;
        }
        else if (this.selectedHandle.handle === 'right') {
          this.selectedHandle.step.parameters.targetOnFalse = el.step.id;
        }
      }
    }

    if (this.mouseState !== 'idle' && this.mouseState !== 'cameraMove') {
      this.dataChanged();
    }
    this.mouseState = 'idle';
    this.extraHighlightStep = null;
    this.draw();
  }

  private onMouseLeave(): void {
    if (this.mouseState !== 'idle' && this.mouseState !== 'cameraMove') {
      this.dataChanged();
    }
    this.mouseState = 'idle';
    this.extraHighlightStep = null;
    this.draw();
  }

  private onClickControls(e: MouseEvent): void {
    const button = (e.target as HTMLElement).closest('button[data-role]');
    if (!button) {
      return;
    }
    const role = button.getAttribute('data-role');
    if (role === 'center') {
      const startStep = this.steps.find(s => s.type === 'start');
      if (startStep) {
        this.setCameraZoom(5);
        this.setCameraPosition(startStep.rectangle.center);
        this.draw();
      }
    }
    else if (role === 'help') {
    }
    else if (role === 'add-file') {
      // The extension shows a file picker, then answers like a file drop
      this.dropWorldCoordinate = { x: this.cameraX, y: this.cameraY };
      this.dispatchEvent(new CustomEvent('PickFile'));
    }
    else if (role === 'add') {
      // Find highest id
      let highestId = 0;
      for (let i = 0; i < this.steps.length; ++i) {
        if (highestId < this.steps[i].id) {
          highestId = this.steps[i].id;
        }
      }
      const type = button.getAttribute('data-step');
      const newStep = new CanvasStep(++highestId, { x: this.cameraX, y: this.cameraY }, type as StepType, '', '', {});
      this.steps.push(newStep);
      this.selectedStep = newStep;
      SequenceDetails.showStep(this.selectedStep);
      this.setTab('props');
      this.dataChanged();
      this.draw();
    }
  }

  private onDrop(e: DragEvent) {
    if (e.dataTransfer === null) {
      return;
    }
    e.preventDefault();
    this.dropWorldCoordinate = this.screenToWorld({ x: e.offsetX, y: e.offsetY });

    // "Add step" buttons from the sidebar
    const plain = e.dataTransfer.getData('text/plain');
    if (plain.startsWith('create:')) {
      this.dropCreate(plain.substring(7));
      return;
    }

    // File dropped from the VS Code explorer (shift + drag). Depending on the
    // VS Code version, the file is given as a URI list or as plain text.
    const candidates = [
      e.dataTransfer.getData('application/vnd.code.uri-list'),
      e.dataTransfer.getData('text/uri-list'),
      plain
    ];
    for (const candidate of candidates) {
      const first = candidate
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line.length > 0 && !line.startsWith('#'));
      if (first) {
        this.dispatchEvent(new CustomEvent('GetFileRelative', { detail: first }));
        return;
      }
    }

    // File dropped from the OS file manager: the webview only gets the file
    // name (no path), so the extension looks it up in the workspace.
    const file = e.dataTransfer.files.item(0);
    if (file && file.name) {
      this.dispatchEvent(new CustomEvent('FindFileByName', { detail: file.name }));
    }
  }

  private onDragOver(e: DragEvent) {
    e.preventDefault();
  }

  /**
   * Last phase when drag and dropping a file into editor. Will create the step.
   */
  public dropCreate(type: string) {
    // Sanitize input
    if (typeof type !== 'string' || !['script', 'gui', 'condition', 'sequence', 'end'].includes(type)) {
      return;
    }

    // Find highest id
    let highestId = 0;
    for (let i = 0; i < this.steps.length; ++i) {
      if (highestId < this.steps[i].id) {
        highestId = this.steps[i].id;
      }
    }

    // Add step
    const newStep = new CanvasStep(++highestId, this.dropWorldCoordinate || { x: 0, y: 0 }, type as StepType, '', '', {});
    this.steps.push(newStep);
    this.selectedStep = newStep;
    SequenceDetails.showStep(this.selectedStep);
    this.setTab('props');
    this.dataChanged();
    this.draw();
  }

  /**
   * Last phase when drag and dropping a file into editor. Will create the step.
   */
  public dropResponse(filepath: string) {
    // Sanitize input
    if (typeof filepath !== 'string' || filepath.length === 0) {
      return;
    }

    // Detect type
    let type: StepType = 'script';
    filepath = filepath.toLowerCase();
    if (filepath.endsWith('.pgui')) {
      type = 'gui';
    }
    else if (filepath.endsWith('.pseq')) {
      type = 'sequence';
    }
    else if (filepath.endsWith('.r') || filepath.endsWith('.py')) {
      type = 'script';
    }
    else {
      return;
    }

    // Generate name
    const regexId = /^([^.]*)/m.exec(filepath);
    const id = regexId ? regexId[1] : filepath;

    // Find highest id
    let highestId = 0;
    for (let i = 0; i < this.steps.length; ++i) {
      if (highestId < this.steps[i].id) {
        highestId = this.steps[i].id;
      }
    }

    // Add step
    const newStep = new CanvasStep(++highestId, this.dropWorldCoordinate || { x: 0, y: 0 }, type, id, id, { file: filepath });
    this.steps.push(newStep);
    this.selectedStep = newStep;
    SequenceDetails.showStep(this.selectedStep);
    this.setTab('props');
    this.dataChanged();
    this.draw();
  }

  private onKeyDown(e: KeyboardEvent) {
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || (active instanceof HTMLElement && active.isContentEditable)) {
      return;
    }

    if (this.selectedStep && (e.key === 'Backspace' || e.key === 'Delete')) {
      this.deleteCurrentStep();
    }
    else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '+' || e.key === '=')) {
      this.zoomStep(1);
    }
    else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '-' || e.key === '_')) {
      this.zoomStep(-1);
    }
  }

  /**
   * Remove the currently selected step from the sequence.
   */
  private deleteCurrentStep() {
    // Check
    if (this.selectedStep === null || this.selectedStep.type === 'start') {
      return;
    }

    // Remove all target to this step
    this.steps.forEach(step => {
      if (step.parameters.target === this.selectedStep?.id) {
        step.parameters.target = undefined;
      }
      if (step.parameters.targetOnFalse === this.selectedStep?.id) {
        step.parameters.targetOnFalse = undefined;
      }
    });

    // Remove step
    const index = this.steps.findIndex(s => s.id === this.selectedStep?.id);
    this.steps.splice(index, 1);
    this.selectedStep = null;

    // Update UI
    SequenceDetails.showEmpty();
    this.dataChanged();
    this.draw();
  }
}

(function () {
  let initialState = {};
  let lastState = {};

  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const editor = new SequenceEditor();
  editor.addEventListener('OnDidChange', () => {
    const newState = editor.getState();
    if (!deepEqual(lastState, newState)) {
      lastState = structuredClone(newState);
      vscode.postMessage({ type: 'OnDidChange', edit: { state: editor.getState() } });
    }
  });
  editor.addEventListener('GetFileRelative', (e: CustomEventInit<string>) => {
    vscode.postMessage({ type: 'GetFileRelative', path: e.detail });
  });
  editor.addEventListener('PickFile', () => {
    vscode.postMessage({ type: 'PickFile' });
  });
  editor.addEventListener('FindFileByName', (e: CustomEventInit<string>) => {
    vscode.postMessage({ type: 'FindFileByName', name: e.detail });
  });
  editor.addEventListener('CheckFiles', (e: CustomEventInit<string[]>) => {
    vscode.postMessage({ type: 'CheckFiles', paths: e.detail });
  });

  window.addEventListener('message', async e => {
    const { type, body, requestId } = e.data;
    if (type === 'init') {
      initialState = structuredClone(body.untitled ? {} : body.value);
      lastState = structuredClone(initialState);
      editor.setState(initialState);
    }
    else if (type === 'update') {
      // content is sent when the file is reloaded from disk: it is the new initial state
      if (body.content) {
        initialState = structuredClone(body.content);
      }
      const state = body.edits.length > 0 ? body.edits[body.edits.length - 1].state : initialState;
      lastState = structuredClone(state);
      editor.setState(state);
    }
    else if (type === 'getFileData') {
      vscode.postMessage({ type: 'response', requestId, body: editor.getState() });
    }
    else if (type === 'GetFileRelativeResponse') {
      editor.dropResponse(body);
    }
    else if (type === 'CheckFilesResponse') {
      editor.computeErrorsWithMissingFiles(body);
    }
  });

  vscode.postMessage({ type: 'ready' });
}());