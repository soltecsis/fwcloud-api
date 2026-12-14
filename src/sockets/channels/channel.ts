import * as uuid from 'uuid';
import { SocketMessage } from '../messages/socket-message';
import { EventEmitter } from 'events';
import { Request } from 'express';
import io from 'socket.io';
import { app } from '../../fonaments/abstract-application';
import { WebSocketService } from '../web-socket.service';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';

export class Channel extends EventEmitter {
  protected _id: string;
  protected _listener: EventEmitter;

  constructor(id: string, listener: EventEmitter) {
    super();
    this._id = id;
    this._listener = listener;
  }

  get id(): string {
    return this._id;
  }

  public message(payload: object): boolean {
    const message = new SocketMessage(payload, this._id);
    return this._listener.emit(this._id, message);
  }

  public emit(event: string | symbol, ...args: any[]): boolean {
    if (event === 'message') {
      return this.message(args[0]);
    }

    return super.emit(event, ...args);
  }

  public static async fromRequest(request: Request): Promise<Channel> {
    if (request.session.socketId && request.inputs.has('channel_id')) {
      const websocketService: WebSocketService = await app().getService<WebSocketService>(
        WebSocketService.name,
      );
      let listener: EventEmitter = new EventEmitter();

      if (websocketService.hasSocket(request.session.socketId)) {
        listener = websocketService.getSocket(request.session.socketId);
      }
      const id: string = request.inputs.get('channel_id', uuid.v1());

      return new Channel(id, listener);
    }

    return new Channel(uuid.v1(), new EventEmitter());
  }
}

/** Correlates policy progress without changing the shared channel for other operations. */
export class PolicyProgress extends EventEmitter {
  readonly operationId: string;
  private readonly legacy: boolean;
  private finished = false;
  private confirmed = true;
  private readonly defaultPhaseId: string;

  constructor(
    private readonly channel: Channel,
    operationId?: unknown,
    private readonly defaultPhase?: string,
  ) {
    super();
    if (
      operationId !== undefined &&
      (typeof operationId !== 'string' || !uuid.validate(operationId))
    ) {
      throw new HttpException('Invalid policy progress operation identifier', 400);
    }
    this.legacy = operationId === undefined;
    this.operationId = typeof operationId === 'string' ? operationId : uuid.v4();
    this.defaultPhaseId = defaultPhase ? uuid.v4() : undefined;
  }

  public emit(event: string | symbol, ...args: any[]): boolean {
    if (event === 'policy_stream_unconfirmed') {
      this.confirmed = false;
      return true;
    }
    if (event === 'policy_node_state') {
      if (this.finished) return false;
      return this.channel.emit('message', {
        type: 'policy_node_state',
        ...args[0],
        operation_id: this.operationId,
      });
    }
    if (event === 'message') {
      if (this.finished || args[0]?.type === 'end') return false;
      return this.channel.emit('message', {
        ...(this.defaultPhase ? { phase: this.defaultPhase, phase_id: this.defaultPhaseId } : {}),
        ...args[0],
        operation_id: this.operationId,
      });
    }
    return super.emit(event, ...args);
  }

  public finish(legacyEnd = false): void {
    if (this.finished) return;
    this.finished = true;
    if (this.legacy && legacyEnd) {
      this.channel.emit('message', { type: 'end', highlight: false, message: '' });
    }
    this.channel.emit('message', {
      type: 'policy_operation_end',
      operation_id: this.operationId,
      drain_status: this.confirmed ? 'confirmed' : 'unconfirmed',
    });
  }
}
