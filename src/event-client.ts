import { z } from 'zod';
import { Knex } from 'knex';
import { EventInput, ZEvent, ZEventInput } from './event-schema';
import { DataFilter, operatorMap, QueryOperators } from './query-types';

export type EventClient<
  TEventUnion extends ZEvent,
  TEventInputUnion extends ZEventInput,
> = {
  saveEvent: <T extends z.infer<TEventUnion>['type']>(
    event: z.infer<TEventInputUnion> & { type: T },
  ) => Promise<Extract<z.infer<TEventUnion>, { type: T }>>;
  saveEvents: <T extends z.infer<TEventUnion>['type']>(
    events: (z.infer<TEventInputUnion> & { type: T })[],
  ) => Promise<Array<Extract<z.infer<TEventUnion>, { type: T }>>>;
  getLatestEvent: <T extends z.infer<TEventUnion>['type']>(
    params: GetLatestEventParams<T>,
  ) => Promise<Extract<z.infer<TEventUnion>, { type: T }> | null>;
  getEventStream: <T extends z.infer<TEventUnion>['type']>(
    params: GetEventStreamParams<T>,
  ) => Promise<Array<Extract<z.infer<TEventUnion>, { type: T }>>>;
  getEventStreams: <T extends z.infer<TEventUnion>['type']>(params: {
    streams: Array<{ types: T[]; filter?: DataFilter }>;
    afterId?: bigint;
  }) => Promise<Array<Extract<z.infer<TEventUnion>, { type: T }>>>;
  saveProjection: (params: SaveProjectionParams) => Promise<void>;
  forceUpdateProjection: (params: UpdateProjectionParams) => Promise<void>;
  conditionalUpdateProjection: (
    params: ConditionalUpdateProjectionParams,
  ) => Promise<void>;
  getProjection: <TProjection extends Projection<string, unknown>>(
    params: GetProjectionParams,
  ) => Promise<TProjection | null>;
  queryProjections: <TProjection extends Projection<string, unknown>>(
    params: QueryProjectionsParams,
  ) => Promise<TProjection[]>;
  saveEventWithStreamValidation: <T extends z.infer<TEventInputUnion>['type']>(
    params: SaveEventWithValidationParams<
      EventInput<Extract<z.infer<TEventInputUnion>, { type: T }>>
    >,
  ) => Promise<Extract<z.infer<TEventUnion>, { type: T }>>;
  saveEventsWithStreamValidation: <T extends z.infer<TEventInputUnion>['type']>(
    params: SaveEventsWithValidationParams<
      Extract<z.infer<TEventInputUnion>, { type: T }>
    >,
  ) => Promise<Array<Extract<z.infer<TEventUnion>, { type: T }>>>;
};

export type Event<EType extends string, EData> = {
  id: bigint;
  type: EType;
  data: EData;
  timestamp: number;
};

export type Projection<PType extends string, PData> = {
  id: string;
  type: PType;
  data: PData;
  lastEventId: bigint;
};

type GetLatestEventParams<T extends string = string> = {
  type: T;
  filter?: DataFilter;
};

type GetEventStreamParams<T extends string = string> = {
  types: T[];
  filter?: DataFilter;
  afterId?: bigint;
};

type SaveProjectionParams = {
  type: string;
  id: string;
  data: unknown;
  eventId: bigint;
};

type UpdateProjectionParams = {
  type: string;
  id: string;
  data: unknown;
};

type ConditionalUpdateProjectionParams = UpdateProjectionParams & {
  eventId: bigint;
};

type GetProjectionParams = {
  type: string;
  id: string;
};

type QueryProjectionsParams = {
  type: string;
  filter?: DataFilter;
};

type SaveEventWithValidationParams<TEvent> = {
  event: TEvent;
  latestEventId: bigint;
  streams: Array<{
    types: string[];
    filter?: DataFilter;
  }>;
};

type SaveEventsWithValidationParams<TEvent> = {
  events: TEvent[];
  latestEventId: bigint;
  streams: Array<{
    types: string[];
    filter?: DataFilter;
  }>;
};

const applyDataFilters = (query: Knex.QueryBuilder, filter?: DataFilter) => {
  if (!filter) return query;

  for (const [field, operators] of Object.entries(filter)) {
    for (const [op, value] of Object.entries(operators)) {
      const sqlOperator = operatorMap[op as keyof QueryOperators<unknown>];

      if (!sqlOperator) {
        throw new Error(`Unknown operator: ${op}`);
      }

      if (Array.isArray(value)) {
        // Handle IN and NOT IN
        if (op === 'nin') {
          query = query.whereRaw(`data->>'${field}' != ALL(?)`, [value]);
        } else {
          query = query.whereRaw(`data->>'${field}' = ANY(?)`, [value]);
        }
      } else if (typeof value === 'number') {
        // Cast to numeric for number comparisons
        query = query.whereRaw(
          `CAST(data->>'${field}' AS numeric) ${sqlOperator} ?`,
          value,
        );
      } else if (typeof value === 'boolean') {
        // Handle boolean values
        query = query.whereRaw(
          `CAST(data->>'${field}' AS boolean) ${sqlOperator} ?`,
          value,
        );
      } else {
        // String comparison (default)
        query = query.whereRaw(`data->>'${field}' ${sqlOperator} ?`, value);
      }
    }
  }

  return query;
};

export const createEventClient = <
  TEventUnion extends ZEvent,
  TEventInputUnion extends ZEventInput,
>(
  eventUnion: TEventUnion,
  inputUnion: TEventInputUnion,
  knex: Knex,
): EventClient<TEventUnion, TEventInputUnion> => {
  return {
    saveEvent: async <T extends z.infer<TEventUnion>['type']>(
      event: z.infer<TEventInputUnion> & { type: T },
    ) => {
      // Validate the input
      const validatedInput = inputUnion.parse(event);

      // Insert into database
      const [savedEvent] = await knex('events')
        .insert({
          type: validatedInput.type,
          data: validatedInput.data,
        })
        .returning(['id', 'type', 'data', 'created_at', 'updated_at']);

      // Parse and validate the complete event - transformation happens automatically
      const result = eventUnion.parse(savedEvent) as Extract<
        z.infer<TEventUnion>,
        { type: T }
      >;
      return result;
    },

    saveEvents: async <T extends z.infer<TEventUnion>['type']>(
      events: (z.infer<TEventInputUnion> & { type: T })[],
    ) => {
      // Validate all inputs first
      const validatedInputs = events.map((event) => inputUnion.parse(event));

      // Insert all events in a transaction
      const savedEvents = await knex.transaction(async (trx) => {
        const events = await trx('events')
          .insert(
            validatedInputs.map((input) => ({
              type: input.type,
              data: input.data,
            })),
          )
          .returning(['id', 'type', 'data', 'created_at', 'updated_at']);

        return events;
      });
      const toParsed = (event: any) =>
        eventUnion.parse(event) as Extract<z.infer<TEventUnion>, { type: T }>;

      // Parse and validate all events
      return savedEvents.map(toParsed);
    },

    getLatestEvent: async <T extends z.infer<TEventUnion>['type']>(
      params: GetLatestEventParams<T>,
    ) => {
      let query = knex('events').where('type', params.type);

      query = applyDataFilters(query, params.filter);
      query = query.orderBy('id', 'desc').limit(1);

      const [event] = await query.select('*');
      return event
        ? (eventUnion.parse(event) as Extract<
            z.infer<TEventUnion>,
            { type: T }
          >)
        : null;
    },

    getEventStream: async <T extends z.infer<TEventUnion>['type']>(
      params: GetEventStreamParams<T>,
    ) => {
      let query = knex('events').whereIn('type', params.types);

      if (params.afterId) {
        query = query.where('id', '>', params.afterId.toString());
      }

      query = applyDataFilters(query, params.filter);
      query = query.orderBy('id', 'asc');

      const events = await query.select('*');
      const toParsed = (event: any) =>
        eventUnion.parse(event) as Extract<z.infer<TEventUnion>, { type: T }>;
      return events.map(toParsed);
    },

    getEventStreams: async <T extends z.infer<TEventUnion>['type']>(params: {
      streams: Array<{ types: T[]; filter?: DataFilter }>;
      afterId?: bigint;
    }): Promise<Array<Extract<z.infer<TEventUnion>, { type: T }>>> => {
      let query = knex('events').distinctOn('id');

      if (params.afterId) {
        query = query.where('id', '>', params.afterId.toString());
      }

      // Build OR conditions for each stream
      query = query.where((builder) => {
        params.streams.forEach((stream) => {
          builder.orWhere((subBuilder) => {
            subBuilder.whereIn('type', stream.types);
            applyDataFilters(subBuilder, stream.filter);
          });
        });
      });

      // Order by id to maintain chronological order
      query = query.orderBy('id', 'asc');

      const events = await query.select('*');
      const toParsed = (event: any) =>
        eventUnion.parse(event) as Extract<z.infer<TEventUnion>, { type: T }>;
      return events.map(toParsed);
    },

    saveProjection: async (params) => {
      await knex('projections')
        .insert({
          type: params.type,
          id: params.id,
          data: params.data,
          latest_event_id: params.eventId.toString(),
        })
        .onConflict(['type', 'id'])
        .merge({
          data: params.data,
          latest_event_id: params.eventId.toString(),
          updated_at: knex.fn.now(),
        });
    },

    forceUpdateProjection: async (params) => {
      await knex('projections')
        .where({
          type: params.type,
          id: params.id,
        })
        .update({
          data: params.data,
          updated_at: knex.fn.now(),
        });
    },

    /**
     * Updates a projection only if its latest_event_id is less than the supplied eventId.
     * This ensures that newer versions of the projection are not overwritten by older events.
     *
     * @throws {Error} If the projection's latest_event_id is greater than or equal to the supplied eventId
     */
    conditionalUpdateProjection: async (params) => {
      const result = await knex('projections')
        .where({
          type: params.type,
          id: params.id,
        })
        .whereRaw('CAST(latest_event_id AS BIGINT) < ?', [
          params.eventId.toString(),
        ])
        .update({
          data: params.data,
          latest_event_id: params.eventId.toString(),
          updated_at: knex.fn.now(),
        })
        .returning('id');

      if (!result?.length) {
        throw new Error('Concurrent modification detected');
      }
    },

    getProjection: async <TProjection extends Projection<string, unknown>>(
      params: GetProjectionParams,
    ) => {
      const result = await knex('projections')
        .where('type', params.type)
        .where('id', params.id)
        .first();

      if (!result) return null;

      const projection = {
        id: result.id,
        type: result.type,
        data: result.data,
        lastEventId: BigInt(result.latest_event_id),
      } as TProjection;

      return projection;
    },

    queryProjections: async <TProjection extends Projection<string, unknown>>(
      params: QueryProjectionsParams,
    ) => {
      let query = knex('projections').where('type', params.type);
      query = applyDataFilters(query, params.filter);

      const results = await query.select('*');
      return results.map((result) => ({
        ...result,
        lastEventId: BigInt(result.latest_event_id),
      })) as TProjection[];
    },

    saveEventWithStreamValidation: async <
      T extends z.infer<TEventInputUnion>['type'],
    >(
      params: SaveEventWithValidationParams<
        EventInput<Extract<z.infer<TEventInputUnion>, { type: T }>>
      >,
    ): Promise<Extract<z.infer<TEventUnion>, { type: T }>> => {
      // Validate the input
      const validatedInput = inputUnion.parse(params.event);

      // Define the CTE using Knex query builder
      const newerEventsQuery = knex
        .select('id')
        .from('events')
        .where('id', '>', params.latestEventId.toString())
        .where((builder) => {
          params.streams.forEach((stream) => {
            builder.orWhere((subBuilder) => {
              subBuilder.whereIn('type', stream.types);
              applyDataFilters(subBuilder, stream.filter);
            });
          });
        })
        .limit(1);

      const sql = `
        WITH newer_events AS (${newerEventsQuery.toString()})
        INSERT INTO events (type, data)
        SELECT ?, ?::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM newer_events)
        RETURNING id, type, data, created_at, updated_at;
      `;

      // Use raw for the insert with CTE
      const result = await knex.raw(sql, [
        validatedInput.type,
        validatedInput.data,
      ]);

      if (!result?.rows?.[0]) {
        throw new Error('Concurrent modification detected');
      }

      return eventUnion.parse(result.rows[0]) as Extract<
        z.infer<TEventUnion>,
        { type: T }
      >;
    },

    saveEventsWithStreamValidation: async <
      T extends z.infer<TEventInputUnion>['type'],
    >(
      params: SaveEventsWithValidationParams<
        Extract<z.infer<TEventInputUnion>, { type: T }>
      >,
    ): Promise<Array<Extract<z.infer<TEventUnion>, { type: T }>>> => {
      // Validate all inputs
      const validatedInputs = params.events.map((event) =>
        inputUnion.parse(event),
      );

      // Define the CTE using Knex query builder
      const newerEventsQuery = knex
        .select('id')
        .from('events')
        .where('id', '>', params.latestEventId.toString())
        .where((builder) => {
          params.streams.forEach((stream) => {
            builder.orWhere((subBuilder) => {
              subBuilder.whereIn('type', stream.types);
              applyDataFilters(subBuilder, stream.filter);
            });
          });
        })
        .limit(1);

      const sql = `
        WITH newer_events AS (${newerEventsQuery.toString()})
        INSERT INTO events (type, data)
        SELECT * FROM (VALUES ${validatedInputs.map(() => '(?, ?::jsonb)').join(',')}) AS v(type, data)
        WHERE NOT EXISTS (SELECT 1 FROM newer_events)
        RETURNING id, type, data, created_at, updated_at;
      `;

      const values = validatedInputs.flatMap((input) => [
        input.type,
        JSON.stringify(input.data),
      ]);
      const result = await knex.raw(sql, values);

      if (!result?.rows?.length) {
        throw new Error('Concurrent modification detected');
      }

      return result.rows.map((event: z.infer<TEventUnion>) =>
        eventUnion.parse(event),
      );
    },
  };
};
