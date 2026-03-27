import React, { useEffect } from 'react';
import { useGraph, initBridge } from './stores/useGraph';
import NeuralMap from './components/NeuralMap';
import SessionCards from './components/SessionCards';

export default function App() {
  useEffect(() => {
    const unsubscribe = initBridge();
    return unsubscribe;
  }, []);

  const graphData = useGraph(s => s.graphData);
  const hookPort = useGraph(s => s.hookPort);

  return (
    <div className="monet-root">
      {graphData ? (
        <>
          <NeuralMap />
          <SessionCards />
        </>
      ) : (
        <div className="monet-loading">
          <div className="monet-loading-text">
            {hookPort > 0
              ? `Monet listening on port ${hookPort}. Waiting for project scan...`
              : 'Initializing Neural Map...'}
          </div>
        </div>
      )}
    </div>
  );
}
