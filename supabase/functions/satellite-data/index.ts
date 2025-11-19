import { corsHeaders } from '../_shared/cors.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const body = await req.json();
    const { bbox, fromDate, toDate, latitude, longitude } = body;

    const clientId = Deno.env.get('SENTINELHUB_CLIENT_ID');
    const clientSecret = Deno.env.get('SENTINELHUB_CLIENT_SECRET');

    if (!clientId || !clientSecret) {
      throw new Error('SentinelHub credentials missing');
    }

    // Determine bbox from coordinates if not provided
    let useBbox = bbox;
    if (!useBbox && latitude && longitude) {
      // Create small bbox around coordinates (0.05 degree buffer ~5km)
      const buffer = 0.05;
      useBbox = [
        longitude - buffer,
        latitude - buffer,
        longitude + buffer,
        latitude + buffer,
      ];
    }

    if (!useBbox) {
      throw new Error('Either bbox or coordinates required');
    }

    // 🔐 Get OAuth token
    const tokenResponse = await fetch(
      'https://services.sentinel-hub.com/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=client_credentials&client_id=${clientId}&client_secret=${clientSecret}`,
      }
    );

    if (!tokenResponse.ok) {
      throw new Error('Failed to authenticate with SentinelHub');
    }

    const { access_token } = await tokenResponse.json();

    // Determine time range
    const to = toDate || new Date().toISOString();
    const from = fromDate || new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();

    // 🟢 NDVI + Temperature evalscript
    const evalscript = `
      //VERSION=3
      function setup() {
        return {
          input: [{
            bands: ["B04", "B08", "B11"],
            units: "REFLECTANCE"
          }],
          output: [
            { id: "ndvi", bands: 1, sampleType: "FLOAT32" },
            { id: "temp", bands: 1, sampleType: "FLOAT32" }
          ]
        };
      }

      function evaluatePixel(sample) {
        let ndvi = (sample.B08 - sample.B04) / (sample.B08 + sample.B04 + 0.0001);
        // Simplified temperature estimation from B11 (SWIR)
        let temp = 25 + (sample.B11 * 50); // Rough estimation
        return {
          ndvi: [ndvi],
          temp: [temp]
        };
      }
    `;

    // 🟢 Statistical API for time series
    const statsUrl = 'https://services.sentinel-hub.com/api/v1/statistics';

    const statsBody = {
      input: {
        bounds: {
          bbox: useBbox,
          properties: { crs: 'http://www.opengis.net/def/crs/EPSG/0/4326' },
        },
        data: [
          {
            type: 'sentinel-2-l2a',
            dataFilter: {
              timeRange: { from, to },
              maxCloudCoverage: 30,
            },
          },
        ],
      },
      aggregation: {
        timeRange: {
          from,
          to,
        },
        aggregationInterval: {
          of: 'P1D', // Daily
        },
        evalscript,
        resx: 100,
        resy: 100,
      },
    };

    const statsResponse = await fetch(statsUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(statsBody),
    });

    if (!statsResponse.ok) {
      const errorText = await statsResponse.text();
      throw new Error(`SentinelHub error: ${errorText}`);
    }

    const statsData = await statsResponse.json();

    // Parse results into clean array
    const results: any[] = [];

    if (statsData.data && statsData.data.length > 0) {
      for (const item of statsData.data) {
        const date = item.interval.from.split('T')[0]; // Extract date
        
        const ndviStats = item.outputs?.ndvi?.bands?.B0?.stats;
        const tempStats = item.outputs?.temp?.bands?.B0?.stats;

        if (ndviStats) {
          results.push({
            date,
            ndvi: parseFloat(ndviStats.mean.toFixed(3)),
            temperature: tempStats ? parseFloat(tempStats.mean.toFixed(1)) : 25,
            timestamp: item.interval.from,
          });
        }
      }
    }

    // If requesting single point (not time series), return single value
    if (latitude && longitude && !fromDate && !toDate) {
      // Get most recent value
      const latest = results.length > 0 ? results[results.length - 1] : null;
      
      return new Response(
        JSON.stringify({
          ndvi: latest?.ndvi ?? 0.65,
          timestamp: latest?.timestamp ?? new Date().toISOString(),
        }),
        {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    // Return time series
    return new Response(
      JSON.stringify({
        data: results,
        bbox: useBbox,
        from,
        to,
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  } catch (error) {
    console.error('Satellite data error:', error);
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  }
});
