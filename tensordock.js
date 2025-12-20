// src/tensordock.js
const axios = require('axios');

const BASE_URL = (process.env.TENSORDOCK_BASE_URL || 'https://dashboard.tensordock.com').replace(/\/+$/, '');
const API_KEY = process.env.TENSORDOCK_API_KEY || '';

function tdConfig() {
  return {
    timeout: 15000, // 15s hard timeout to prevent "starting forever"
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      Accept: 'application/json'
    }
  };
}

async function getInstance(instanceId) {
  // Mock mode: return a predictable placeholder so the UI can still show a "connect" panel.
  if (!API_KEY) {
    console.log('[tensordock] mock get instance', instanceId);
    return {
      type: 'instance',
      id: instanceId,
      status: 'running',
      ipAddress: '127.0.0.1',
      portForwards: [
        { internal_port: 3389, external_port: 3389 },
        { internal_port: 22, external_port: 22 }
      ]
    };
  }

  // TensorDock v2 docs: GET /api/v2/instances/{id}
  const res = await axios.get(`${BASE_URL}/api/v2/instances/${instanceId}`, tdConfig());
  return res.data;
  
}

async function startInstance(instanceId) {
  // Simple mock mode when API key is not configured, so you can demo without real calls.
  if (!API_KEY) {
    console.log('[tensordock] mock start for instance', instanceId);
    return {
      data: {
        type: 'instance',
        id: instanceId,
        attributes: { status: 'starting' }
      }
    };
  }
  console.log('Starting TensorDock instance:', instanceId);
  const res = await axios.post(`${BASE_URL}/api/v2/instances/${instanceId}/start`, {}, tdConfig());
  return res.data;  
}

async function stopInstance(instanceId) {
  if (!API_KEY) {
    console.log('[tensordock] mock stop for instance', instanceId);
    return {
      data: {
        type: 'instance',
       id: instanceId,
        attributes: { status: 'stopping' }
      }
    };
  }

  const res = await axios.post(`${BASE_URL}/api/v2/instances/${instanceId}/stop`, {}, tdConfig());
  return res.data;  
}

module.exports = {
  startInstance,
  stopInstance,
  getInstance
};
