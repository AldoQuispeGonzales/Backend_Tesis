export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'PPP BackEnd API',
    version: '1.0.0',
    description: 'API del sistema Sistema_Transporte (Node.js + Express + PostgreSQL).'
  },
  servers: [{ url: '/', description: 'Current host' }],
  tags: [
    { name: 'Health' },
    { name: 'Series' },
    { name: 'Lookup' },
    { name: 'Clients' },
    { name: 'Vehicles' },
    { name: 'Drivers' },
    { name: 'Orders' },
    { name: 'Billing' },
    { name: 'Config' },
    { name: 'Security' }
  ],
  paths: {
    '/api/health': {
      get: {
        tags: ['Health'],
        summary: 'Health check',
        responses: {
          200: {
            description: 'OK',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } }
          }
        }
      }
    },

    '/api/document-series': {
      get: {
        tags: ['Series'],
        summary: 'Lista series configuradas',
        parameters: [
          {
            name: 'companyRuc',
            in: 'query',
            required: false,
            schema: { type: 'string' }
          }
        ],
        responses: {
          200: {
            description: 'OK',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/DocumentSeriesList' } } }
          }
        }
      }
    },
    '/api/document-series/check-password': {
      post: {
        tags: ['Series'],
        summary: 'Valida password de series',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { password: { type: 'string' } },
                required: ['password']
              }
            }
          }
        },
        responses: {
          200: {
            description: 'OK',
            content: {
              'application/json': {
                schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
              }
            }
          }
        }
      }
    },
    '/api/document-series/set': {
      post: {
        tags: ['Series'],
        summary: 'Crea o actualiza serie (actualizar requiere password)',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/DocumentSeriesSetRequest' } } }
        },
        responses: {
          200: { description: 'OK', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } },
          401: { description: 'Password requerido/incorrecto' }
        }
      }
    },
    '/api/document-series/allocate': {
      post: {
        tags: ['Series'],
        summary: 'Asigna serie/correlativo e incrementa',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  docType: { $ref: '#/components/schemas/BillingDocType' },
                  companyRuc: { type: 'string' }
                },
                required: ['docType']
              }
            }
          }
        },
        responses: {
          200: {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { series: { type: 'string' }, correlative: { type: 'integer' } },
                  required: ['series', 'correlative']
                }
              }
            }
          }
        }
      }
    },

    '/api/lookup/dni/{dni}': {
      get: {
        tags: ['Lookup'],
        summary: 'Consulta DNI (API Peru) y normaliza',
        parameters: [{ name: 'dni', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'OK' }, 400: { description: 'DNI inválido' } }
      }
    },
    '/api/lookup/ruc/{ruc}': {
      get: {
        tags: ['Lookup'],
        summary: 'Consulta RUC (API Peru) y normaliza',
        parameters: [{ name: 'ruc', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'OK' }, 400: { description: 'RUC inválido' } }
      }
    },

    '/api/clients': {
      get: {
        tags: ['Clients'],
        summary: 'Lista clientes',
        responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Client' } } } } } }
      },
      post: {
        tags: ['Clients'],
        summary: 'Crea cliente',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ClientUpsert' } } } },
        responses: { 201: { description: 'Creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Client' } } } } }
      }
    },
    '/api/clients/{id}': {
      put: {
        tags: ['Clients'],
        summary: 'Actualiza cliente',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ClientUpsert' } } } },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      },
      delete: {
        tags: ['Clients'],
        summary: 'Elimina cliente',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },

    '/api/vehicles': {
      get: {
        tags: ['Vehicles'],
        summary: 'Lista vehículos',
        responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Vehicle' } } } } } }
      },
      post: {
        tags: ['Vehicles'],
        summary: 'Crea vehículo',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/VehicleUpsert' } } } },
        responses: { 201: { description: 'Creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Vehicle' } } } } }
      }
    },
    '/api/vehicles/{id}': {
      put: {
        tags: ['Vehicles'],
        summary: 'Actualiza vehículo',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/VehicleUpsert' } } } },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      },
      delete: {
        tags: ['Vehicles'],
        summary: 'Elimina vehículo',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },

    '/api/drivers': {
      get: {
        tags: ['Drivers'],
        summary: 'Lista choferes',
        responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Driver' } } } } } }
      },
      post: {
        tags: ['Drivers'],
        summary: 'Crea chofer',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DriverUpsert' } } } },
        responses: { 201: { description: 'Creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Driver' } } } } }
      }
    },
    '/api/drivers/{id}': {
      put: {
        tags: ['Drivers'],
        summary: 'Actualiza chofer',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/DriverUpsert' } } } },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      },
      delete: {
        tags: ['Drivers'],
        summary: 'Elimina chofer',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },

    '/api/orders': {
      get: {
        tags: ['Orders'],
        summary: 'Lista pedidos',
        parameters: [
          { name: 'date', in: 'query', required: false, schema: { type: 'string', format: 'date' } },
          { name: 'status', in: 'query', required: false, schema: { $ref: '#/components/schemas/OrderStatus' } },
          { name: 'clientId', in: 'query', required: false, schema: { type: 'integer' } }
        ],
        responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/OrderListItem' } } } } } }
      },
      post: {
        tags: ['Orders'],
        summary: 'Crea pedido',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderCreate' } } } },
        responses: { 201: { description: 'Creado', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } } } } }
      }
    },
    '/api/orders/{id}': {
      put: {
        tags: ['Orders'],
        summary: 'Actualiza pedido',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderUpdate' } } } },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      },
      delete: {
        tags: ['Orders'],
        summary: 'Elimina pedido',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },
    '/api/orders/{id}/assign': {
      post: {
        tags: ['Orders'],
        summary: 'Asigna vehículo/chofer a pedido',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  vehicleId: { type: 'integer' },
                  driverId: { type: 'integer' },
                  userId: { type: 'integer', nullable: true }
                },
                required: ['vehicleId', 'driverId']
              }
            }
          }
        },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Cambia estado de pedido',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  status: { $ref: '#/components/schemas/OrderStatus' },
                  userId: { type: 'integer', nullable: true }
                },
                required: ['status']
              }
            }
          }
        },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },
    '/api/orders/{id}/events': {
      get: {
        tags: ['Orders'],
        summary: 'Lista eventos/historial de pedido',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/OrderEvent' } } } } } }
      }
    },

    '/api/billing-documents': {
      get: {
        tags: ['Billing'],
        summary: 'Lista documentos de facturación',
        responses: { 200: { description: 'OK' } }
      },
      post: {
        tags: ['Billing'],
        summary: 'Crea documento de facturación (asigna serie/correlativo)',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/BillingCreate' } } } },
        responses: { 201: { description: 'Creado' } }
      }
    },
    '/api/billing-documents/{id}': {
      put: {
        tags: ['Billing'],
        summary: 'Actualiza estado/respuesta SUNAT',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/BillingUpdate' } } } },
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      },
      delete: {
        tags: ['Billing'],
        summary: 'Elimina documento',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' }, 404: { description: 'No encontrado' } }
      }
    },

    '/api/config/company': {
      get: { tags: ['Config'], summary: 'Obtiene empresa', responses: { 200: { description: 'OK' } } },
      put: { tags: ['Config'], summary: 'Actualiza empresa', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Company' } } } }, responses: { 200: { description: 'OK' } } }
    },
    '/api/config/igv': {
      get: { tags: ['Config'], summary: 'Obtiene IGV', responses: { 200: { description: 'OK' } } },
      put: {
        tags: ['Config'],
        summary: 'Registra IGV (nueva vigencia)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { igvRate: { type: 'number' }, companyRuc: { type: 'string' } }, required: ['igvRate'] } } } },
        responses: { 200: { description: 'OK' } }
      }
    },
    '/api/config/certificate': {
      get: { tags: ['Config'], summary: 'Obtiene certificado', responses: { 200: { description: 'OK' } } },
      put: { tags: ['Config'], summary: 'Registra certificado', responses: { 200: { description: 'OK' } } }
    },
    '/api/config/sunat': {
      get: { tags: ['Config'], summary: 'Obtiene config SUNAT', responses: { 200: { description: 'OK' } } },
      put: { tags: ['Config'], summary: 'Registra config SUNAT', responses: { 200: { description: 'OK' } } }
    },

    '/api/roles': {
      get: { tags: ['Security'], summary: 'Lista roles', responses: { 200: { description: 'OK' } } },
      post: { tags: ['Security'], summary: 'Crea rol', responses: { 201: { description: 'Creado' } } }
    },
    '/api/permissions': {
      get: { tags: ['Security'], summary: 'Lista permisos', responses: { 200: { description: 'OK' } } }
    },
    '/api/users': {
      get: { tags: ['Security'], summary: 'Lista usuarios', responses: { 200: { description: 'OK' } } },
      post: { tags: ['Security'], summary: 'Crea usuario', responses: { 201: { description: 'Creado' } } }
    },
    '/api/roles/{id}': {
      put: {
        tags: ['Security'],
        summary: 'Actualiza rol',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' } }
      },
      delete: {
        tags: ['Security'],
        summary: 'Elimina rol',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' } }
      }
    },
    '/api/users/{id}': {
      put: { tags: ['Security'], summary: 'Actualiza usuario', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: { description: 'OK' } } },
      delete: { tags: ['Security'], summary: 'Elimina usuario', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: { description: 'OK' } } }
    }
  },
  components: {
    schemas: {
      Health: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok']
      },
      BillingDocType: {
        type: 'string',
        enum: ['Boleta', 'Factura', 'Nota de crédito', 'Nota de venta']
      },
      OrderStatus: {
        type: 'string',
        enum: ['Pendiente', 'En ruta', 'Entregado']
      },
      DocumentSeriesList: {
        type: 'object',
        properties: {
          companyId: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                docType: { $ref: '#/components/schemas/BillingDocType' },
                series: { type: 'string' },
                nextCorrelative: { type: 'integer' }
              },
              required: ['docType', 'series', 'nextCorrelative']
            }
          }
        },
        required: ['companyId', 'items']
      },
      DocumentSeriesSetRequest: {
        type: 'object',
        properties: {
          docType: { $ref: '#/components/schemas/BillingDocType' },
          series: { type: 'string' },
          nextCorrelative: { type: 'integer' },
          password: { type: 'string', nullable: true },
          companyRuc: { type: 'string', nullable: true }
        },
        required: ['docType', 'series', 'nextCorrelative']
      },
      Client: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          documentType: { type: 'string', enum: ['RUC', 'DNI'] },
          documentNumber: { type: 'string' },
          name: { type: 'string' },
          address: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string' },
          clientType: { type: 'string', enum: ['empresa', 'persona'] }
        },
        required: ['id', 'documentType', 'documentNumber', 'name', 'address', 'phone', 'email', 'clientType']
      },
      ClientUpsert: {
        type: 'object',
        properties: {
          documentType: { type: 'string', enum: ['RUC', 'DNI'] },
          documentNumber: { type: 'string' },
          name: { type: 'string' },
          address: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string' },
          clientType: { type: 'string', enum: ['empresa', 'persona'] }
        },
        required: ['documentType', 'documentNumber', 'name', 'address', 'phone', 'email', 'clientType']
      },
      Vehicle: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          plate: { type: 'string' },
          capacity: { type: 'number' },
          status: { type: 'string', enum: ['Disponible', 'En ruta', 'Mantenimiento'] },
          soat: { type: 'string' },
          technicalReview: { type: 'string' }
        },
        required: ['id', 'plate', 'capacity', 'status', 'soat', 'technicalReview']
      },
      VehicleUpsert: {
        type: 'object',
        properties: {
          plate: { type: 'string' },
          capacity: { type: 'number' },
          status: { type: 'string', enum: ['Disponible', 'En ruta', 'Mantenimiento'] },
          soat: { type: 'string' },
          technicalReview: { type: 'string' }
        },
        required: ['plate', 'capacity', 'status', 'soat', 'technicalReview']
      },
      Driver: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          dni: { type: 'string' },
          license: { type: 'string' },
          phone: { type: 'string' },
          status: { type: 'string', enum: ['Activo', 'Inactivo', 'Suspendido'] }
        },
        required: ['id', 'name', 'dni', 'license', 'phone', 'status']
      },
      DriverUpsert: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          dni: { type: 'string' },
          license: { type: 'string' },
          phone: { type: 'string' },
          status: { type: 'string', enum: ['Activo', 'Inactivo', 'Suspendido'] }
        },
        required: ['name', 'dni', 'license', 'phone', 'status']
      },
      OrderListItem: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          clientId: { type: 'integer' },
          clientName: { type: 'string' },
          clientDocument: { type: 'string' },
          zone: { type: 'string', enum: ['Centro', 'Norte', 'Sur', 'Este', 'Oeste'] },
          deliveryAddress: { type: 'string' },
          serviceType: { type: 'string', enum: ['Agua potable', 'Piscina', 'Obra'] },
          quantity: { type: 'number' },
          price: { type: 'number' },
          deliveryDate: { type: 'string' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          vehicle: { type: 'string', nullable: true },
          driver: { type: 'string', nullable: true }
        }
      },
      OrderCreate: {
        type: 'object',
        properties: {
          clientId: { type: 'integer' },
          zone: { type: 'string', enum: ['Centro', 'Norte', 'Sur', 'Este', 'Oeste'] },
          deliveryAddress: { type: 'string' },
          serviceType: { type: 'string', enum: ['Agua potable', 'Piscina', 'Obra'] },
          quantity: { type: 'number' },
          price: { type: 'number' },
          deliveryDate: { type: 'string', format: 'date' },
          status: { $ref: '#/components/schemas/OrderStatus' }
        },
        required: ['clientId', 'zone', 'deliveryAddress', 'serviceType', 'quantity', 'price', 'deliveryDate', 'status']
      },
      OrderUpdate: { $ref: '#/components/schemas/OrderCreate' },
      OrderEvent: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          eventAt: { type: 'string' },
          eventType: { type: 'string' },
          message: { type: 'string' }
        }
      },
      BillingCreate: {
        type: 'object',
        properties: {
          type: { $ref: '#/components/schemas/BillingDocType' },
          clientId: { type: 'integer', nullable: true },
          orderId: { type: 'integer', nullable: true },
          clientDocument: { type: 'string' },
          clientName: { type: 'string' },
          detail: { type: 'string' },
          subtotal: { type: 'number' },
          channel: { type: 'string' },
          certificatePath: { type: 'string' },
          companyRuc: { type: 'string' }
        },
        required: ['type', 'clientDocument', 'clientName', 'detail', 'subtotal']
      },
      BillingUpdate: {
        type: 'object',
        properties: {
          sunatStatus: { type: 'string', enum: ['Borrador', 'Aceptado', 'Rechazado'], nullable: true },
          response: { type: 'string', nullable: true },
          channel: { type: 'string', nullable: true }
        }
      },
      Company: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          ruc: { type: 'string' },
          address: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string' },
          urbanizacion: { type: 'string' },
          distrito: { type: 'string' },
          provincia: { type: 'string' },
          departamento: { type: 'string' },
          companyRuc: { type: 'string' }
        }
      }
    }
  }
};
