/** Schema fragments shared by routes. They validate requests and generate /docs. */
export const latLngProps = {
  lat: { type: 'number', minimum: -85, maximum: 85 },
  lng: { type: 'number', minimum: -180, maximum: 180 },
} as const;

export const pointSchema = {
  type: 'object', required: ['lat', 'lng'], properties: latLngProps,
} as const;

export const secured = { security: [{ bearer: [] }] };

export const errorSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' }, message: { type: 'string' }, details: {}, request_id: { type: 'string' },
      },
    },
  },
} as const;

const nullable = (type: string) => ({ type: [type, 'null'] });

export const orderSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
    total: { type: 'number', description: 'Rupees' },
    payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUND_DUE'] },
    customer_id: { type: 'string' },
    restaurant_id: { type: 'string' },
    rider_id: nullable('string'),
    items: { type: 'array', items: { type: 'object', additionalProperties: true } },
    pickup: pointSchema,
    drop: pointSchema,
    eta_seconds: nullable('integer'),
    eta_at: nullable('string'),
    promised_at: nullable('string'),
    created_at: { type: 'string' },
  },
  additionalProperties: true,
} as const;
